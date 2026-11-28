/* Neo4j dump 容器解析（浏览器版）
 * DZV1(zstd) / DGV1(gzip) -> 解压 -> [24B 头] + tar -> neostore.* 文件
 */
(function (global) {
  'use strict';
  var N4J = (global.N4J = global.N4J || {});

  function detectFormat(u8) {
    if (!u8 || u8.length < 4) throw new Error('文件过短，无法识别 dump 格式');
    var magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (magic === 'DZV1') return { kind: 'zstd', offset: 4, label: 'DZV1 (Zstandard)' };
    if (magic === 'DGV1') return { kind: 'gzip', offset: 4, label: 'DGV1 (Gzip)' };
    if (u8[0] === 0x28 && u8[1] === 0xb5 && u8[2] === 0x2f && u8[3] === 0xfd) {
      return { kind: 'zstd', offset: 0, label: 'raw-zstd' };
    }
    return { kind: 'unknown', offset: 0, label: 'unknown' };
  }

  async function decompress(u8) {
    var fmt = detectFormat(u8);
    if (fmt.kind === 'zstd') {
      if (!global.fzstd || typeof global.fzstd.decompress !== 'function') {
        throw new Error('缺少 zstd 解压库 vendor/fzstd.js');
      }
      return { raw: global.fzstd.decompress(u8.subarray(fmt.offset)), format: fmt.label };
    }
    if (fmt.kind === 'gzip') {
      if (typeof global.DecompressionStream === 'undefined') {
        throw new Error('当前浏览器不支持 gzip 解压');
      }
      var stream = new Blob([u8.subarray(fmt.offset)]).stream()
        .pipeThrough(new global.DecompressionStream('gzip'));
      var buf = await new Response(stream).arrayBuffer();
      return { raw: new Uint8Array(buf), format: fmt.label };
    }
    // 兜底：尝试按 zstd 解
    try {
      return { raw: global.fzstd.decompress(u8), format: 'raw-zstd' };
    } catch (e) {
      throw new Error('未知 dump 格式，魔数 ' + fmt.label);
    }
  }

  function findTarStart(raw) {
    function hasMagic(p) {
      return p + 262 <= raw.length &&
        raw[p + 257] === 0x75 && raw[p + 258] === 0x73 && raw[p + 259] === 0x74 &&
        raw[p + 260] === 0x61 && raw[p + 261] === 0x72; // "ustar"
    }
    if (hasMagic(0)) return 0;
    if (hasMagic(24)) return 24;
    for (var p = 0; p + 512 <= raw.length && p < 4096; p += 512) {
      if (hasMagic(p)) return p;
    }
    return 24;
  }

  function readCString(u8, off, len) {
    var end = off;
    var limit = Math.min(off + len, u8.length);
    var s = '';
    while (end < limit && u8[end] !== 0) {
      s += String.fromCharCode(u8[end]);
      end++;
    }
    return s;
  }

  function parsePax(u8) {
    var out = {};
    var p = 0;
    var dec = new TextDecoder('utf-8');
    while (p < u8.length) {
      var sp = p;
      while (sp < u8.length && u8[sp] !== 0x20) sp++;
      if (sp >= u8.length) break;
      var len = parseInt(readCString(u8, p, sp - p), 10);
      if (!isFinite(len) || len <= 0 || p + len > u8.length) break;
      var rec = dec.decode(u8.subarray(sp + 1, p + len)).replace(/\n$/, '');
      var eq = rec.indexOf('=');
      if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
      p += len;
    }
    return out;
  }

  /** 解析 tar 流。支持 ustar / PAX / GNU longname。 */
  function parseTar(u8, start) {
    var entries = [];
    var p = start;
    var pax = null;
    var longName = null;
    while (p + 512 <= u8.length) {
      var allZero = true;
      for (var i = 0; i < 512; i++) {
        if (u8[p + i] !== 0) { allZero = false; break; }
      }
      if (allZero) break;

      var name = readCString(u8, p, 100);
      var prefix = readCString(u8, p + 345, 155);
      var sizeField = readCString(u8, p + 124, 12).trim();
      var size = sizeField ? (parseInt(sizeField.replace(/^0+/, '') || '0', 8) || 0) : 0;
      var typeflag = String.fromCharCode(u8[p + 156] || 0);
      var dataStart = p + 512;
      var data = u8.subarray(dataStart, dataStart + size);
      var baseName = prefix ? prefix + '/' + name : name;
      var next = dataStart + Math.ceil(size / 512) * 512;

      if (typeflag === 'x' || typeflag === 'X') {
        var extra = parsePax(data);
        pax = Object.assign({}, pax || {}, extra);
      } else if (typeflag === 'L') {
        longName = readCString(data, 0, data.length);
      } else if (typeflag === 'K' || typeflag === 'g') {
        // 忽略
      } else {
        var full = longName || (pax && pax.path) || baseName;
        full = full.replace(/^\.\//, '');
        var isDir = typeflag === '5' || full.endsWith('/');
        entries.push({ name: full, size: size, isDir: isDir, data: isDir ? null : data });
        pax = null;
        longName = null;
      }
      p = next;
    }
    return entries;
  }

  /** 定位 neostore 目录，返回 { dir, files: Map<basename, Uint8Array> }。 */
  function resolveStoreFiles(entries) {
    var normalized = entries.filter(function (e) { return !e.isDir; })
      .map(function (e) { return { name: e.name.replace(/^\.\//, '').replace(/^\//, ''), data: e.data }; })
      .filter(function (e) {
        return e.name.indexOf('PaxHeaders') === -1 && !/(^|\/)\._/.test(e.name);
      });

    var nodeEntry = null;
    for (var i = 0; i < normalized.length; i++) {
      var n = normalized[i].name;
      if (n === 'neostore.nodestore.db' || n.endsWith('/neostore.nodestore.db')) {
        nodeEntry = normalized[i];
        break;
      }
    }
    if (!nodeEntry) throw new Error('dump 中找不到 neostore.nodestore.db，可能不是有效的 Neo4j store dump');

    var dir = nodeEntry.name.indexOf('/') >= 0
      ? nodeEntry.name.slice(0, nodeEntry.name.lastIndexOf('/') + 1) : '';
    var files = new Map();
    normalized.forEach(function (e) {
      if (dir && e.name.indexOf(dir) !== 0) return;
      var base = e.name.slice(dir.length);
      if (base.indexOf('/') >= 0) return;
      if (base.indexOf('neostore') !== 0 || /\.id$/.test(base)) return;
      files.set(base, e.data);
    });
    return { dir: dir, files: files };
  }

  /** 读取并解包 dump（纯内存）。 */
  async function readDump(u8) {
    var res = await decompress(u8);
    var raw = res.raw;
    var tarStart = findTarStart(raw);
    var entries = parseTar(raw, tarStart);
    var store = resolveStoreFiles(entries);
    return { format: res.format, dir: store.dir, files: store.files, entries: entries, raw: raw };
  }

  N4J.format = {
    detectFormat: detectFormat,
    decompress: decompress,
    findTarStart: findTarStart,
    parseTar: parseTar,
    resolveStoreFiles: resolveStoreFiles,
    readDump: readDump
  };
})(typeof self !== 'undefined' ? self : this);
