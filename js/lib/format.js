'use strict';

const fs = require('fs');
const zlib = require('zlib');

/**  Neo4j .dump 容器格式识别、解压与 tar 解包。
 *
 *  Neo4j 4.x/5.x 的 .dump 文件结构：
 *    [4 字节魔数 DZV1 或 DGV1][zstd / gzip 压缩流]
 *  解压后：
 *    [24 字节 Neo4j 头][标准 tar 流，内含 neostore.* 文件]
 *  DZV1 = Zstandard，DGV1 = Gzip（后者不常用）。
 */

function detectFormat(buf) {
  if (buf.length < 4) throw new Error('文件过短，无法识别 dump 格式');
  const magic = buf.subarray(0, 4).toString('latin1');
  if (magic === 'DZV1') return { kind: 'zstd', offset: 4, label: 'DZV1 (Zstandard)' };
  if (magic === 'DGV1') return { kind: 'gzip', offset: 4, label: 'DGV1 (Gzip)' };
  // 裸 zstd 帧魔数 28 B5 2F FD
  if (buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) {
    return { kind: 'zstd', offset: 0, label: 'raw-zstd' };
  }
  return { kind: 'unknown', offset: 0, label: 'unknown' };
}

function getZstdDecompressSync() {
  if (typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync;
  // Node < 22 的降级方案：需要 npm i fzstd
  try {
    const fzstd = require('fzstd');
    return (input) => Buffer.from(fzstd.decompress(input));
  } catch (_) {
    throw new Error('当前 Node.js 不支持 zstd（需 Node >= 22），或安装 fzstd: npm i fzstd');
  }
}

/** 解压 dump，返回解压后的完整字节流。 */
function decompress(buf) {
  const fmt = detectFormat(buf);
  let raw;
  if (fmt.kind === 'zstd') {
    raw = getZstdDecompressSync()(buf.subarray(fmt.offset));
  } else if (fmt.kind === 'gzip') {
    raw = zlib.gunzipSync(buf.subarray(fmt.offset));
  } else {
    // 尝试按 zstd 再解一次，兼容某些变体
    try {
      raw = getZstdDecompressSync()(buf);
    } catch (e) {
      throw new Error(`未知 dump 格式（魔数 ${buf.subarray(0, 4).toString('hex')}）: ${e.message}`);
    }
  }
  return { raw: Buffer.from(raw), format: fmt.label };
}

/** 解压后前 24 字节是 Neo4j 容器头，之后是标准 tar。
 *  这里用 tar magic 校验，不盲目跳过，兼容不同 Neo4j 版本。 */
function findTarStart(raw) {
  // ustar magic 位于 tar 头偏移 257
  const hasTarMagic = (p) => p + 262 <= raw.length &&
    raw.subarray(p + 257, p + 262).toString('latin1') === 'ustar';
  if (hasTarMagic(0)) return 0;
  if (hasTarMagic(24)) return 24;
  for (let p = 0; p + 512 <= raw.length && p < 4096; p += 512) {
    if (hasTarMagic(p)) return p;
  }
  return 24; // 兜底
}

function readCString(buf, off, len) {
  let end = off;
  const limit = Math.min(off + len, buf.length);
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(off, end).toString('utf8');
}

/** 解析 PAX 扩展头：形如 "30 path=./neostore\n"。 */
function parsePax(data) {
  const out = {};
  let p = 0;
  while (p < data.length) {
    let sp = p;
    while (sp < data.length && data[sp] !== 0x20) sp++;
    if (sp >= data.length) break;
    const len = parseInt(data.subarray(p, sp).toString('latin1'), 10);
    if (!Number.isFinite(len) || len <= 0 || p + len > data.length) break;
    const rec = data.subarray(sp + 1, p + len).toString('utf8').replace(/\n$/, '');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}

/** 解析 tar 流，返回条目列表。支持 ustar / PAX / GNU longname。 */
function parseTar(buf, start = 0) {
  const entries = [];
  let p = start;
  let pax = null;
  let longName = null;
  while (p + 512 <= buf.length) {
    const h = buf.subarray(p, p + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (h[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    const name = readCString(h, 0, 100);
    const prefix = readCString(h, 345, 155);
    const sizeField = readCString(h, 124, 12).trim();
    let size = 0;
    if (sizeField) {
      // 标准 tar 用八进制；部分实现用 base-256（最高位为 1）
      if (sizeField.charCodeAt(0) & 0x80) {
        size = 0;
        for (let i = 0; i < sizeField.length; i++) {
          size = size * 256 + (sizeField.charCodeAt(i) & (i === 0 ? 0x7f : 0xff));
        }
      } else {
        size = parseInt(sizeField.replace(/^0+/, '') || '0', 8) || 0;
      }
    }
    const typeflag = String.fromCharCode(h[156] || 0);
    const dataStart = p + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    const baseName = prefix ? `${prefix}/${name}` : name;
    const next = dataStart + Math.ceil(size / 512) * 512;

    if (typeflag === 'x' || typeflag === 'X') {
      pax = { ...(pax || {}), ...parsePax(data) };
    } else if (typeflag === 'L') {
      longName = readCString(data, 0, data.length);
    } else if (typeflag === 'K' || typeflag === 'g') {
      // GNU longlink / global pax：忽略
    } else {
      let full = longName || (pax && pax.path) || baseName;
      full = full.replace(/^\.\//, '');
      const isDir = typeflag === '5' || full.endsWith('/');
      entries.push({ name: full, size, typeflag, data: isDir ? null : data, isDir });
      pax = null;
      longName = null;
    }
    p = next;
  }
  return entries;
}

/** 从 tar 条目中定位 neostore 目录，返回 { dir, files: Map<basename, Buffer> }。 */
function resolveStoreFiles(entries) {
  const normalized = entries
    .filter((e) => !e.isDir)
    .map((e) => ({ ...e, name: e.name.replace(/^\.\//, '').replace(/^\//, '') }))
    .filter((e) => !e.name.includes('PaxHeaders') && !/(^|\/)\._/.test(e.name));

  const nodeEntry = normalized.find(
    (e) => e.name === 'neostore.nodestore.db' || e.name.endsWith('/neostore.nodestore.db')
  );
  if (!nodeEntry) {
    throw new Error('dump 中找不到 neostore.nodestore.db，可能不是有效的 Neo4j store dump');
  }
  const dir = nodeEntry.name.includes('/')
    ? nodeEntry.name.slice(0, nodeEntry.name.lastIndexOf('/') + 1)
    : '';
  const files = new Map();
  for (const e of normalized) {
    if (dir && !e.name.startsWith(dir)) continue;
    const base = e.name.slice(dir.length);
    if (base.includes('/')) continue;
    // 只保留 store 数据文件：neostore.* 且排除 .id（id 生成器元数据）/ .id 状态文件
    if (!base.startsWith('neostore') || /\.id$/.test(base)) continue;
    files.set(base, e.data);
  }
  return { dir, files };
}

/** 读取 dump 文件并提取 store 文件（纯内存，不落盘）。 */
function readDump(dumpPath) {
  const buf = fs.readFileSync(dumpPath);
  const { raw, format } = decompress(buf);
  const tarStart = findTarStart(raw);
  const entries = parseTar(raw, tarStart);
  const { dir, files } = resolveStoreFiles(entries);
  return { format, dir, files, entries, raw };
}

/** 将 store 文件落盘到指定目录。 */
function extractDump(dumpPath, outputDir, { filter = null } = {}) {
  const path = require('path');
  const { dir, files } = readDump(dumpPath);
  fs.mkdirSync(outputDir, { recursive: true });
  let count = 0;
  for (const [name, data] of files) {
    if (filter && !filter(name)) continue;
    const target = path.join(outputDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    count++;
  }
  return { dir, count };
}

module.exports = {
  detectFormat, decompress, findTarStart, parseTar, parsePax,
  resolveStoreFiles, readDump, extractDump,
};
