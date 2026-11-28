'use strict';

const { END, readUInt, FixedRecordReader } = require('./reader');
const { TokenManager, PropertyManager } = require('./decoder');

/** 自动探测页大小：Neo4j 允许 4096 / 8192 / 16384。
 *  用关系记录中的 type_id 是否落在 token 表最大 id 内来打分。 */
function choosePageSize(files, endian = '>') {
  const candidates = [4096, 8192, 16384];
  const relBuf = files.get('neostore.relationshipstore.db');
  const tokenBuf = files.get('neostore.relationshiptypestore.db');
  if (!relBuf || !tokenBuf) return 4096;

  function maxTokenId(pageSize) {
    const reader = new FixedRecordReader(tokenBuf, 5, pageSize);
    let maxId = -1;
    for (const [, data] of reader.iterRecords()) {
      if (data[0] & 0x01) maxId = Math.max(maxId, readUInt(data, 1, 4, endian));
    }
    return maxId;
  }

  function score(pageSize, maxId) {
    if (maxId < 0) return 0;
    const reader = new FixedRecordReader(relBuf, 34, pageSize);
    let valid = 0;
    let total = 0;
    for (const [, data] of reader.iterRecords()) {
      if (!(data[0] & 0x01)) continue;
      total++;
      const typeId = readUInt(data, 9, 4, endian) & 0xffff;
      if (typeId <= maxId) valid++;
      if (total >= 2000) break;
    }
    return total ? valid / total : 0;
  }

  let best = 4096;
  let bestScore = -1;
  for (const candidate of candidates) {
    if (relBuf.length % candidate !== 0) continue;
    const s = score(candidate, maxTokenId(candidate));
    if (s > bestScore || (s === bestScore && candidate < best)) {
      bestScore = s;
      best = candidate;
    }
  }
  return best;
}

/** Neo4j store 解析器：迭代输出节点与关系。 */
class Neo4jStoreParser {
  constructor(files, { endian = '>', pageSize = null } = {}) {
    this.files = files;
    this.endian = endian;
    this.pageSize = pageSize || choosePageSize(files, endian);

    this.propKeys = new TokenManager(
      files,
      'neostore.propertystore.db.index',
      'neostore.propertystore.db.index.keys',
      { isProp: true, endian, pageSize: this.pageSize }
    );
    this.labels = new TokenManager(
      files,
      'neostore.labeltokenstore.db',
      'neostore.labeltokenstore.db.names',
      { endian, pageSize: this.pageSize }
    );
    this.relTypes = new TokenManager(
      files,
      'neostore.relationshiptypestore.db',
      'neostore.relationshiptypestore.db.names',
      { endian, pageSize: this.pageSize }
    );
    this.props = new PropertyManager(files, this.propKeys, {
      endian, pageSize: this.pageSize,
    });

    this.labelNames = [...this.labels.tokens.values()].filter(Boolean);
    this.relTypeNames = [...this.relTypes.tokens.values()].filter(Boolean);
    this.propKeyNames = [...this.propKeys.tokens.values()].filter(Boolean);
  }

  *parseNodes({ limit = null } = {}) {
    const buf = this.files.get('neostore.nodestore.db');
    if (!buf) return;
    const reader = new FixedRecordReader(buf, 15, this.pageSize);
    let count = 0;
    for (const [recordId, data] of reader.iterRecords()) {
      const header = data[0];
      if (!(header & 0x01)) continue;

      const nextRaw = readUInt(data, 5, 4, this.endian);
      const nextProp = nextRaw === END ? null : nextRaw | ((header & 0xf0) << 28);

      const lsb = BigInt(readUInt(data, 9, 4, this.endian));
      const hsb = BigInt(data[13]);
      const labelsBits = lsb | (hsb << 32n);

      const nodeLabels = [];
      if (!(labelsBits & 0x8000000000n)) {
        const cnt = Number((labelsBits >> 36n) & 0xfn);
        if (cnt > 0 && cnt <= 7) {
          const bitsPerLabel = Math.floor(36 / cnt);
          const mask = (1n << BigInt(bitsPerLabel)) - 1n;
          for (let i = 0; i < cnt; i++) {
            const labelId = Number((labelsBits >> BigInt(i * bitsPerLabel)) & mask);
            const name = this.labels.getTokenName(labelId);
            if (name && !name.startsWith('ID:')) nodeLabels.push(name);
          }
        }
      }

      yield {
        type: 'node',
        id: recordId,
        labels: nodeLabels,
        properties: this.props.getProperties(nextProp),
      };
      count++;
      if (limit != null && count >= limit) break;
    }
  }

  *parseRelationships({ limit = null } = {}) {
    const buf = this.files.get('neostore.relationshipstore.db');
    if (!buf) return;
    const reader = new FixedRecordReader(buf, 34, this.pageSize);
    let count = 0;
    for (const [recordId, data] of reader.iterRecords()) {
      const header = data[0];
      if (!(header & 0x01)) continue;
      // 结构: >B I I I I I I I I B  共 34 字节
      const startLow = readUInt(data, 1, 4, this.endian);
      const endLow = readUInt(data, 5, 4, this.endian);
      const typeAndBits = readUInt(data, 9, 4, this.endian);
      const nextPropRaw = readUInt(data, 29, 4, this.endian);

      const typeId = typeAndBits & 0xffff;
      const nextProp = nextPropRaw === END ? null : nextPropRaw | ((header & 0xf0) << 28);
      const startNode = startLow | ((header & 0x0e) << 31);
      const endNode = endLow | ((typeAndBits & 0x70000000) << 4);

      yield {
        type: 'relationship',
        id: recordId,
        relType: this.relTypes.getTokenName(typeId),
        startNode,
        endNode,
        properties: this.props.getProperties(nextProp),
      };
      count++;
      if (limit != null && count >= limit) break;
    }
  }

  stats() {
    return {
      pageSize: this.pageSize,
      labelTokens: this.labels.tokens.size,
      relTypeTokens: this.relTypes.tokens.size,
      propKeyTokens: this.propKeys.tokens.size,
      labelNames: this.labelNames,
      relTypeNames: this.relTypeNames,
      propKeyNames: this.propKeyNames,
      storeFiles: [...this.files.keys()].sort(),
    };
  }
}

module.exports = { choosePageSize, Neo4jStoreParser };
