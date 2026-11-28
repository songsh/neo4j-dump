/* Neo4j store 二进制读取（浏览器版，Uint8Array + DataView） */
(function (global) {
  'use strict';
  var N4J = (global.N4J = global.N4J || {});

  var END = 0xffffffff;
  var decoder = new TextDecoder('utf-8');

  /** 修复 mojibake：某些 dump 的字符串是「UTF-8 字节被按 latin1 解码」的结果，
   *  这里按 latin1 还原成字节再按 UTF-8 解码。只处理全部码点 <= 0xFF 且含非 ASCII 的串，
   *  不足以误伤正常中文/西文文本。 */
  function repairMojibake(s) {
    if (!s || s.length < 2) return s;
    var hasHigh = false;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c > 0xff) return s;
      if (c >= 0x80) hasHigh = true;
    }
    if (!hasHigh) return s;
    var bytes = new Uint8Array(s.length);
    for (var j = 0; j < s.length; j++) bytes[j] = s.charCodeAt(j);
    try {
      var strict = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (strict !== s) return strict;
      return s;
    } catch (e) {
      // 宽松解码：允许末尾有 1~2 个被截断的字节
      var loose = new TextDecoder('utf-8').decode(bytes);
      var bad = (loose.match(/\uFFFD/g) || []).length;
      if (bad > 0 && bad <= 2) {
        var fixed = loose.replace(/\uFFFD/g, '?');
        if (fixed !== s) return fixed;
      }
      return s;
    }
  }

  /** 大端读取；size=8 返回 BigInt。 */
  function readUInt(u8, off, size, endian) {
    if (!u8 || off < 0 || off + size > u8.length) return 0;
    if (size === 1) return u8[off];
    var le = endian === '<';
    var dv = new DataView(u8.buffer, u8.byteOffset + off, size);
    if (size === 2) return dv.getUint16(0, le);
    if (size === 4) return dv.getUint32(0, le);
    if (size === 8) return dv.getBigUint64(0, le);
    return 0;
  }

  /** 定长记录读取：store 文件按页组织，页内记录紧密排列。 */
  function FixedRecordReader(u8, recordSize, pageSize) {
    this.u8 = u8;
    this.recordSize = recordSize;
    this.pageSize = pageSize || 4096;
    this.recordsPerPage = Math.floor(this.pageSize / recordSize);
    this.maxRecordId = Math.floor(u8.length / this.pageSize) * this.recordsPerPage;
  }

  FixedRecordReader.prototype.readRecord = function (recordId) {
    if (recordId < 0 || recordId >= this.maxRecordId) return null;
    var pageId = Math.floor(recordId / this.recordsPerPage);
    var offset = pageId * this.pageSize + (recordId % this.recordsPerPage) * this.recordSize;
    var rec = this.u8.subarray(offset, offset + this.recordSize);
    return rec.length === this.recordSize ? rec : null;
  };

  FixedRecordReader.prototype.iterRecords = function* (startId) {
    for (var id = startId || 0; id < this.maxRecordId; id++) {
      var rec = this.readRecord(id);
      if (!rec) break;
      yield [id, rec];
    }
  };

  function concatChunks(chunks, total) {
    var out = new Uint8Array(total);
    var p = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], p);
      p += chunks[i].length;
    }
    return out;
  }

  /** 动态存储（字符串/数组）：8 字节头 + 块链。 */
  function DynamicStoreManager(files, fileName, opts) {
    opts = opts || {};
    this.endian = opts.endian || '>';
    var u8 = files && files.get(fileName);
    if (u8 && u8.length >= 4) {
      var rs = readUInt(u8, 0, 4, this.endian);
      this.recordSize = rs && rs < 4096 ? rs : 38;
    } else {
      this.recordSize = 38;
    }
    this.reader = (u8 && this.recordSize > 0)
      ? new FixedRecordReader(u8, this.recordSize, opts.pageSize || 4096)
      : null;
  }

  DynamicStoreManager.prototype.readBytes = function (startBlockId) {
    if (!this.reader || startBlockId == null || startBlockId === END) return new Uint8Array(0);
    var chunks = [];
    var total = 0;
    var curr = startBlockId;
    var visited = new Set();
    while (curr !== END && !visited.has(curr)) {
      visited.add(curr);
      var data = this.reader.readRecord(curr);
      if (!data) break;
      var header = data[0];
      if (!(header & 0x10)) break;
      var nr = (data[1] << 16) | (data[2] << 8) | data[3];
      var next = readUInt(data, 4, 4, this.endian);
      next |= (header & 0x0f) * 0x100000000; // 36 位 next block id
      var chunk = data.subarray(8, 8 + nr);
      chunks.push(chunk);
      total += chunk.length;
      curr = next;
    }
    return concatChunks(chunks, total);
  };

  DynamicStoreManager.prototype.readString = function (startBlockId) {
    var bytes = this.readBytes(startBlockId);
    if (!bytes.length) return null;
    var s = decoder.decode(bytes);
    // 去掉块内未用字节的控制字符填充
    s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]+$/, '');
    s = repairMojibake(s);
    // 修复后可能残留控制字符，统一清掉
    return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  };

  N4J.reader = {
    END: END,
    readUInt: readUInt,
    FixedRecordReader: FixedRecordReader,
    DynamicStoreManager: DynamicStoreManager,
    repairMojibake: repairMojibake
  };
})(typeof self !== 'undefined' ? self : this);
