/* Neo4j 属性 / token / 短字符串解码（浏览器版） */
(function (global) {
  'use strict';
  var N4J = (global.N4J = global.N4J || {});
  var R = N4J.reader;
  var readUInt = R.readUInt;
  var END = R.END;

  var PUNCTUATION = [' ', '_', '.', '-', ':', '/', ' ', '.', '-', '+', ',', "'", '@', '|', ';',
    '*', '?', '&', '%', '#', '(', ')', '$', '<', '>', '='];

  function sanitizeText(s) {
    if (s == null) return s;
    // 短字符串 / 动态字符串块内的未用字节会解出控制字符，统一清掉
    s = String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
    s = s.replace(/\uFFFD/g, '?');
    return N4J.reader.repairMojibake(s);
  }

  var ShortStringDecoder = {
    decode: function (codecId, blocks, length) {
      switch (codecId) {
        case 10:
        case 0: return this._generic(blocks, length, 8, function (x) { return String.fromCharCode(x); });
        case 6: return this._generic(blocks, length, 6, this._decUri.bind(this));
        case 1: return this._generic(blocks, length, 4, this._decNumerical.bind(this));
        case 7: return this._generic(blocks, length, 6, function (x) { return this._decEuropean(x + 0x40); }.bind(this));
        case 9: return this._generic(blocks, length, 7, this._decEuropean.bind(this));
        case 4: return this._generic(blocks, length, 5, this._decLower.bind(this));
        case 3: return this._generic(blocks, length, 5, this._decUpper.bind(this));
        default: return '(Codec ' + codecId + ' len ' + length + ')';
      }
    },
    _generic: function (blocks, length, step, fn) {
      if (!blocks.length) return '';
      var res = '';
      var blockIdx = 0;
      var bitIdx = 39n;
      var current = blocks[0];
      var stepB = BigInt(step);
      for (var i = 0; i < length; i++) {
        var code;
        if (bitIdx + stepB > 64n) {
          var bitsInFirst = 64n - bitIdx;
          var part1 = (current >> bitIdx) & ((1n << bitsInFirst) - 1n);
          blockIdx++;
          if (blockIdx < blocks.length) {
            current = blocks[blockIdx];
            var bitsInSecond = stepB - bitsInFirst;
            var part2 = current & ((1n << bitsInSecond) - 1n);
            code = part1 | (part2 << bitsInFirst);
            bitIdx = bitsInSecond;
          } else {
            code = part1;
          }
        } else {
          code = (current >> bitIdx) & ((1n << stepB) - 1n);
          bitIdx += stepB;
        }
        res += fn(Number(code));
      }
      return res;
    },
    _decPunctuation: function (c) {
      return c >= 0 && c < PUNCTUATION.length ? PUNCTUATION[c] : '?';
    },
    _decUri: function (c) {
      if (c === 0) return ' ';
      if (c <= 0x1a) return String.fromCharCode(c + 96);
      if (c <= 0x29) return String.fromCharCode(c - 32 + 48);
      if (c <= 0x2e) return this._decPunctuation(c - 0x29);
      return this._decPunctuation(c - 0x2f + 9);
    },
    _decNumerical: function (c) {
      return c < 10 ? String.fromCharCode(c + 48) : this._decPunctuation(c - 10 + 6);
    },
    _decLower: function (c) {
      if (c === 0) return ' ';
      if (c <= 0x1a) return String.fromCharCode(c + 96);
      return this._decPunctuation(c === 0x1b ? 1 : c - 0x1a);
    },
    _decUpper: function (c) {
      if (c === 0) return ' ';
      if (c <= 0x1a) return String.fromCharCode(c + 64);
      return this._decPunctuation(c - 0x1a);
    },
    _decEuropean: function (c) {
      if (c < 0x40) {
        if (c === 0x17) return '.';
        if (c === 0x37) return '-';
        return String.fromCharCode(c + 0xc0);
      }
      if (c === 0x40) return ' ';
      if (c === 0x60) return '_';
      if (c >= 0x5b && c < 0x60) return String.fromCharCode(48 + c - 0x5b);
      if (c >= 0x7b && c < 0x80) return String.fromCharCode(53 + c - 0x7b);
      return String.fromCharCode(c);
    }
  };

  /** token 表：id -> 名称 */
  function TokenManager(files, keysPath, namesPath, opts) {
    opts = opts || {};
    this.endian = opts.endian || '>';
    this.tokens = new Map();
    var recordSize = opts.isProp ? 9 : 5;
    var nameIdOffset = opts.isProp ? 5 : 1;
    this.nameStore = new R.DynamicStoreManager(files, namesPath, { endian: this.endian, pageSize: opts.pageSize });
    var u8 = files.get(keysPath);
    if (u8) {
      var reader = new R.FixedRecordReader(u8, recordSize, opts.pageSize || 4096);
      for (var pair of reader.iterRecords()) {
        var tokenId = pair[0], data = pair[1];
        if (data[0] & 0x01) {
          var nameId = readUInt(data, nameIdOffset, 4, this.endian);
          this.tokens.set(tokenId, this.nameStore.readString(nameId));
        }
      }
    }
  }
  TokenManager.prototype.getTokenName = function (id) {
    var name = this.tokens.get(id);
    return name != null ? name : 'ID:' + id;
  };

  function bigToSigned(bi, bits) {
    var mask = (1n << BigInt(bits)) - 1n;
    var v = BigInt(bi) & mask;
    var signBit = 1n << BigInt(bits - 1);
    if (v & signBit) v -= 1n << BigInt(bits);
    return Number(v);
  }
  function bigToFloat32(bi) {
    var dv = new DataView(new ArrayBuffer(4));
    dv.setUint32(0, Number(bi & 0xffffffffn), false);
    return dv.getFloat32(0);
  }
  function bigToFloat64(bi) {
    var dv = new DataView(new ArrayBuffer(8));
    dv.setBigUint64(0, bi & 0xffffffffffffffffn, false);
    return dv.getFloat64(0);
  }

  /** 属性链解析与类型解码 */
  function PropertyManager(files, keyTokens, opts) {
    opts = opts || {};
    this.endian = opts.endian || '>';
    this.keyTokens = keyTokens;
    this.recordSize = 41;
    this.stringStore = new R.DynamicStoreManager(files, 'neostore.propertystore.db.strings', {
      endian: this.endian, pageSize: opts.pageSize
    });
    var u8 = files.get('neostore.propertystore.db');
    this.reader = u8 ? new R.FixedRecordReader(u8, this.recordSize, opts.pageSize || 4096) : null;
  }

  PropertyManager.prototype.getProperties = function (firstPropId) {
    var props = {};
    if (firstPropId == null || firstPropId === END || !this.reader) return props;
    var curr = firstPropId;
    var visited = new Set();
    while (curr != null && curr !== END && !visited.has(curr)) {
      visited.add(curr);
      var data = this.reader.readRecord(curr);
      if (!data) break;
      var mod = data[0];
      var nextRaw = readUInt(data, 5, 4, this.endian);
      var next = nextRaw === END ? null : nextRaw + (mod & 0x0f) * 0x100000000;
      var payload = data.subarray(9, 41);

      var i = 0;
      while (i < 32) {
        if (i + 8 > payload.length) break;
        var block = readUInt(payload, i, 8, this.endian);
        if (block === 0n) break;
        var propType = Number((block >> 24n) & 0x0fn);
        if (propType < 1 || propType > 14) break;
        var keyId = Number(block & 0xffffffn);
        var keyName = this.keyTokens.getTokenName(keyId);

        var blocksUsed = this._blocksUsed(propType, block);
        var allBlocks = [block];
        for (var k = 1; k < blocksUsed; k++) {
          var off = i + 8 * k;
          if (off + 8 > payload.length) break;
          allBlocks.push(readUInt(payload, off, 8, this.endian));
        }
        var value = this._decodeBlock(propType, allBlocks);
        if (value != null && !(typeof value === 'string' &&
            (value.indexOf('Type:') === 0 || value.indexOf('(Codec') === 0 || value === 'Long'))) {
          props[keyName] = value;
        }
        i += 8 * blocksUsed;
      }
      curr = next;
    }
    return props;
  };

  PropertyManager.prototype._blocksUsed = function (propType, block) {
    if ([1, 2, 3, 4, 5, 7, 9, 10, 12, 13, 14].indexOf(propType) >= 0) return 1;
    if (propType === 6) return (block & 0x10000000n) ? 1 : 2;
    if (propType === 8) return 2;
    if (propType === 11) {
      var len = Number((block >> 33n) & 0x3fn);
      if (len <= 3) return 1;
      if (len <= 12) return 2;
      return 3;
    }
    return 1;
  };

  PropertyManager.prototype._decodeBlock = function (propType, blocks) {
    var block = blocks[0];
    switch (propType) {
      case 1: return (block & 1n) === 1n;
      case 2: return bigToSigned((block >> 28n) & 0xffn, 8);
      case 3: return bigToSigned((block >> 28n) & 0xffffn, 16);
      case 4: return sanitizeText(String.fromCharCode(Number((block >> 28n) & 0xffffn)));
      case 5: return bigToSigned((block >> 28n) & 0xffffffffn, 32);
      case 6:
        if (block & 0x10000000n) return Number(((block & 0xfffffffff0000000n) >> 28n) >> 1n);
        if (blocks.length > 1) return bigToSigned(blocks[1], 64);
        return 'Long';
      case 7: return bigToFloat32((block >> 28n) & 0xffffffffn);
      case 8: return blocks.length > 1 ? bigToFloat64(blocks[1]) : null;
      case 9: return sanitizeText(this.stringStore.readString(Number(block >> 28n)));
      case 11: {
        var length = Number((block >> 33n) & 0x3fn);
        var codec = Number((block >> 28n) & 0x1fn);
        return sanitizeText(ShortStringDecoder.decode(codec, blocks, length));
      }
      default: return 'Type:' + propType;
    }
  };

  N4J.decoder = {
    sanitizeText: sanitizeText,
    ShortStringDecoder: ShortStringDecoder,
    TokenManager: TokenManager,
    PropertyManager: PropertyManager
  };
})(typeof self !== 'undefined' ? self : this);
