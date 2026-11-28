'use strict';

const { END, readUInt, FixedRecordReader, DynamicStoreManager } = require('./reader');

function sanitizeText(s) {
  if (s == null) return s;
  return String(s)
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f]+/g, '') // 去除块内填充控制字符
    .replace(/\uFFFD/g, '?');
}

/** Neo4j 短字符串压缩解码：每个字符用 4~8 bit 编码，从 64 位块的 bit39 开始取位。
 *  JS 的 Number 无法安全表示 64 位，这里全部用 BigInt 位运算。 */
const PUNCTUATION = [
  ' ', '_', '.', '-', ':', '/', ' ', '.', '-', '+', ',', "'", '@', '|', ';', '*',
  '?', '&', '%', '#', '(', ')', '$', '<', '>', '=',
];

const ShortStringDecoder = {
  decode(codecId, blocks, length) {
    switch (codecId) {
      case 10:
      case 0: return this._generic(blocks, length, 8, (x) => String.fromCharCode(x));
      case 6: return this._generic(blocks, length, 6, (x) => this._decUri(x));
      case 1: return this._generic(blocks, length, 4, (x) => this._decNumerical(x));
      case 7: return this._generic(blocks, length, 6, (x) => this._decEuropean(x + 0x40));
      case 9: return this._generic(blocks, length, 7, (x) => this._decEuropean(x));
      case 4: return this._generic(blocks, length, 5, (x) => this._decLower(x));
      case 3: return this._generic(blocks, length, 5, (x) => this._decUpper(x));
      default: return `(Codec ${codecId} len ${length})`;
    }
  },

  _generic(blocks, length, step, decodeFn) {
    if (!blocks.length) return '';
    let res = '';
    let blockIdx = 0;
    let bitIdx = 39n;
    let current = blocks[0];
    const stepB = BigInt(step);
    for (let i = 0; i < length; i++) {
      let code;
      if (bitIdx + stepB > 64n) {
        const bitsInFirst = 64n - bitIdx;
        const part1 = (current >> bitIdx) & ((1n << bitsInFirst) - 1n);
        blockIdx++;
        if (blockIdx < blocks.length) {
          current = blocks[blockIdx];
          const bitsInSecond = stepB - bitsInFirst;
          const part2 = current & ((1n << bitsInSecond) - 1n);
          code = part1 | (part2 << bitsInFirst);
          bitIdx = bitsInSecond;
        } else {
          code = part1;
        }
      } else {
        code = (current >> bitIdx) & ((1n << stepB) - 1n);
        bitIdx += stepB;
      }
      res += decodeFn(Number(code));
    }
    return res;
  },

  _decPunctuation(c) {
    return c >= 0 && c < PUNCTUATION.length ? PUNCTUATION[c] : '?';
  },
  _decUri(c) {
    if (c === 0) return ' ';
    if (c <= 0x1a) return String.fromCharCode(c + 'a'.charCodeAt(0) - 1);
    if (c <= 0x29) return String.fromCharCode(c - 0x20 + '0'.charCodeAt(0));
    if (c <= 0x2e) return this._decPunctuation(c - 0x29);
    return this._decPunctuation(c - 0x2f + 9);
  },
  _decNumerical(c) {
    return c < 10 ? String.fromCharCode(c + '0'.charCodeAt(0)) : this._decPunctuation(c - 10 + 6);
  },
  _decLower(c) {
    if (c === 0) return ' ';
    if (c <= 0x1a) return String.fromCharCode(c + 'a'.charCodeAt(0) - 1);
    return this._decPunctuation(c === 0x1b ? 1 : c - 0x1a);
  },
  _decUpper(c) {
    if (c === 0) return ' ';
    if (c <= 0x1a) return String.fromCharCode(c + 'A'.charCodeAt(0) - 1);
    return this._decPunctuation(c - 0x1a);
  },
  _decEuropean(c) {
    if (c < 0x40) {
      if (c === 0x17) return '.';
      if (c === 0x37) return '-';
      return String.fromCharCode(c + 0xc0);
    }
    if (c === 0x40) return ' ';
    if (c === 0x60) return '_';
    if (c >= 0x5b && c < 0x60) return String.fromCharCode('0'.charCodeAt(0) + c - 0x5b);
    if (c >= 0x7b && c < 0x80) return String.fromCharCode('5'.charCodeAt(0) + c - 0x7b);
    return String.fromCharCode(c);
  },
};

/** Token 表：label / 关系类型 / 属性 key 的 id→名称 映射。 */
class TokenManager {
  constructor(files, keysPath, namesPath, { isProp = false, endian = '>', pageSize = null } = {}) {
    this.endian = endian;
    this.tokens = new Map();
    const recordSize = isProp ? 9 : 5;
    const nameIdOffset = isProp ? 5 : 1;
    this.nameStore = new DynamicStoreManager(files, namesPath, { endian, pageSize });
    const buf = files.get(keysPath);
    if (buf) {
      const reader = new FixedRecordReader(buf, recordSize, pageSize || 4096);
      for (const [tokenId, data] of reader.iterRecords()) {
        if (data[0] & 0x01) {
          const nameId = readUInt(data, nameIdOffset, 4, endian);
          const name = this.nameStore.readString(nameId);
          this.tokens.set(tokenId, name);
        }
      }
    }
  }
  getTokenName(id) {
    const name = this.tokens.get(id);
    return name != null ? name : `ID:${id}`;
  }
}

/** 64 位 BigInt → 有符号整数。 */
function bigToSigned(bi, bits) {
  const mask = (1n << BigInt(bits)) - 1n;
  let v = BigInt(bi) & mask;
  const signBit = 1n << BigInt(bits - 1);
  if (v & signBit) v -= 1n << BigInt(bits);
  return Number(v);
}

function bigToFloat32(bi) {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setUint32(0, Number(bi & 0xffffffffn), false);
  return dv.getFloat32(0);
}

function bigToFloat64(bi) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setBigUint64(0, bi & 0xffffffffffffffffn, false);
  return dv.getFloat64(0);
}

/** 属性管理器：解析 property store 记录链，解码各类型属性值。 */
class PropertyManager {
  constructor(files, keyTokens, { endian = '>', pageSize = null } = {}) {
    this.endian = endian;
    this.keyTokens = keyTokens;
    this.recordSize = 41;
    this.propPath = 'neostore.propertystore.db';
    this.stringStore = new DynamicStoreManager(
      files, 'neostore.propertystore.db.strings', { endian, pageSize }
    );
    this.arrayStore = new DynamicStoreManager(
      files, 'neostore.propertystore.db.arrays', { endian, pageSize }
    );
    const buf = files.get(this.propPath);
    this.reader = buf ? new FixedRecordReader(buf, this.recordSize, pageSize || 4096) : null;
  }

  getProperties(firstPropId) {
    const props = {};
    if (firstPropId == null || firstPropId === END || !this.reader) return props;
    let curr = firstPropId;
    const visited = new Set();
    while (curr != null && curr !== END && !visited.has(curr)) {
      visited.add(curr);
      const data = this.reader.readRecord(curr);
      if (!data) break;
      const mod = data[0];
      const nextRaw = readUInt(data, 5, 4, this.endian);
      const next = nextRaw === END ? null : nextRaw | ((mod & 0x0f) << 28);
      const payload = data.subarray(9, 41);

      let i = 0;
      while (i < 32) {
        if (i + 8 > payload.length) break;
        const block = readUInt(payload, i, 8, this.endian); // BigInt
        if (block === 0n) break;
        const propType = Number((block >> 24n) & 0x0fn);
        if (propType < 1 || propType > 14) break;
        const keyId = Number(block & 0xffffffn);
        const keyName = this.keyTokens.getTokenName(keyId);

        const blocksUsed = this._blocksUsed(propType, block);
        const allBlocks = [block];
        for (let k = 1; k < blocksUsed; k++) {
          const off = i + 8 * k;
          if (off + 8 > payload.length) break;
          allBlocks.push(readUInt(payload, off, 8, this.endian));
        }
        const value = this._decodeBlock(propType, allBlocks);
        if (value != null && !(typeof value === 'string' &&
            (value.startsWith('Type:') || value.startsWith('(Codec') || value === 'Long'))) {
          props[keyName] = value;
        }
        i += 8 * blocksUsed;
      }
      curr = next;
    }
    return props;
  }

  _blocksUsed(propType, block) {
    if ([1, 2, 3, 4, 5, 7, 9, 10, 12, 13, 14].includes(propType)) return 1;
    if (propType === 6) return block & 0x10000000n ? 1 : 2;
    if (propType === 8) return 2;
    if (propType === 11) {
      const length = Number((block >> 33n) & 0x3fn);
      if (length <= 3) return 1;
      if (length <= 12) return 2;
      return 3;
    }
    return 1;
  }

  _decodeBlock(propType, blocks) {
    const block = blocks[0];
    switch (propType) {
      case 1: // BOOL
        return (block & 1n) === 1n;
      case 2: // BYTE
        return bigToSigned((block >> 28n) & 0xffn, 8);
      case 3: // SHORT
        return bigToSigned((block >> 28n) & 0xffffn, 16);
      case 4: // CHAR
        return sanitizeText(String.fromCharCode(Number((block >> 28n) & 0xffffn)));
      case 5: // INT
        return bigToSigned((block >> 28n) & 0xffffffffn, 32);
      case 6: { // LONG
        if (block & 0x10000000n) return Number(((block & 0xfffffffff0000000n) >> 28n) >> 1n);
        if (blocks.length > 1) return bigToSigned(blocks[1], 64);
        return 'Long';
      }
      case 7: // FLOAT
        return bigToFloat32((block >> 28n) & 0xffffffffn);
      case 8: // DOUBLE
        return blocks.length > 1 ? bigToFloat64(blocks[1]) : null;
      case 9: // STRING (动态存储)
        return sanitizeText(this.stringStore.readString(Number(block >> 28n)));
      case 11: { // SHORT_STRING
        const length = Number((block >> 33n) & 0x3fn);
        const codec = Number((block >> 28n) & 0x1fn);
        return sanitizeText(ShortStringDecoder.decode(codec, blocks, length));
      }
      default:
        return `Type:${propType}`;
    }
  }
}

module.exports = { sanitizeText, ShortStringDecoder, TokenManager, PropertyManager };
