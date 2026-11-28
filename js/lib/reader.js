'use strict';

const END = 0xffffffff; // Neo4j 的 "无下一记录" 标记

/** 大端读取无符号整数。size=8 时返回 BigInt（避免 JS 精度丢失）。 */
function readUInt(buf, off, size, endian = '>') {
  if (!buf || off < 0 || off + size > buf.length) return 0;
  switch (size) {
    case 1: return buf[off];
    case 2: return endian === '>' ? buf.readUInt16BE(off) : buf.readUInt16LE(off);
    case 4: return endian === '>' ? buf.readUInt32BE(off) : buf.readUInt32LE(off);
    case 8: return endian === '>' ? buf.readBigUInt64BE(off) : buf.readBigUInt64LE(off);
    default: return 0;
  }
}

/** Neo4j store 文件按页组织：每页 page_size 字节，页头占 16 字节，
 *  但记录从页首按 record_size 紧密排列（页头空间计入 strides）。 */
class FixedRecordReader {
  constructor(buf, recordSize, pageSize = 4096) {
    this.buf = buf;
    this.recordSize = recordSize;
    this.pageSize = pageSize;
    this.recordsPerPage = Math.floor(pageSize / recordSize);
    this.maxRecordId = Math.floor(buf.length / pageSize) * this.recordsPerPage;
  }

  readRecord(recordId) {
    if (!this.buf || recordId < 0 || recordId >= this.maxRecordId) return null;
    const pageId = Math.floor(recordId / this.recordsPerPage);
    const offsetInPage = (recordId % this.recordsPerPage) * this.recordSize;
    const offset = pageId * this.pageSize + offsetInPage;
    const rec = this.buf.subarray(offset, offset + this.recordSize);
    return rec.length === this.recordSize ? rec : null;
  }

  *iterRecords(startId = 0) {
    for (let id = startId; id < this.maxRecordId; id++) {
      const rec = this.readRecord(id);
      if (!rec) break;
      yield [id, rec];
    }
  }
}

/** 动态存储（字符串 / 数组）：记录头 8 字节，块链串接。
 *  头字节 bit4(0x10) 表示 in-use；低 4 位参与 36 位 next block id。 */
class DynamicStoreManager {
  constructor(files, fileName, { endian = '>', pageSize = null } = {}) {
    this.endian = endian;
    const buf = files && files.get(fileName);
    if (buf && buf.length >= 4) {
      const raw = readUInt(buf, 0, 4, endian);
      this.recordSize = raw && raw < 4096 ? raw : 38;
    } else {
      this.recordSize = 38;
    }
    this.reader = buf && this.recordSize > 0
      ? new FixedRecordReader(buf, this.recordSize, pageSize || 4096)
      : null;
  }

  readBytes(startBlockId) {
    if (!this.reader || startBlockId == null || startBlockId === END) return Buffer.alloc(0);
    const chunks = [];
    let curr = startBlockId;
    const visited = new Set();
    while (curr !== END && !visited.has(curr)) {
      visited.add(curr);
      const data = this.reader.readRecord(curr);
      if (!data) break;
      const header = data[0];
      if (!(header & 0x10)) break; // 非 in-use
      const nrOfBytes = (data[1] << 16) | (data[2] << 8) | data[3];
      let next = readUInt(data, 4, 4, this.endian);
      next |= (header & 0x0f) << 32; // 36 位 next block id
      chunks.push(Buffer.from(data.subarray(8, 8 + nrOfBytes)));
      curr = next;
    }
    return Buffer.concat(chunks);
  }

  readString(startBlockId) {
    const data = this.readBytes(startBlockId);
    if (!data.length) return null;
    let s = data.toString('utf8');
    if (s.includes('\ufffd')) s = data.toString('latin1');
    // 去掉 Neo4j 块内未用字节的填充（\0 与 \x01 控制字符）
    return s.replace(/[\0-\x08\x0b\x0c\x0e-\x1f]+$/, '');
  }
}

module.exports = { END, readUInt, FixedRecordReader, DynamicStoreManager };
