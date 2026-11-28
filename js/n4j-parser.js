/* Neo4j store 解析：节点 / 关系 / 索引（浏览器版）
 * 注意：JS 的 << 是 32 位操作，高位偏移一律用乘法代替。
 */
(function (global) {
  'use strict';
  var N4J = (global.N4J = global.N4J || {});
  var R = N4J.reader;
  var D = N4J.decoder;
  var readUInt = R.readUInt;
  var END = R.END;

  function choosePageSize(files, endian) {
    var candidates = [4096, 8192, 16384];
    var relBuf = files.get('neostore.relationshipstore.db');
    var tokenBuf = files.get('neostore.relationshiptypestore.db');
    if (!relBuf || !tokenBuf) return 4096;

    function maxTokenId(pageSize) {
      var reader = new R.FixedRecordReader(tokenBuf, 5, pageSize);
      var maxId = -1;
      for (var pair of reader.iterRecords()) {
        if (pair[1][0] & 0x01) maxId = Math.max(maxId, readUInt(pair[1], 1, 4, endian));
      }
      return maxId;
    }
    function score(pageSize, maxId) {
      if (maxId < 0) return 0;
      var reader = new R.FixedRecordReader(relBuf, 34, pageSize);
      var valid = 0, total = 0;
      for (var pair of reader.iterRecords()) {
        if (!(pair[1][0] & 0x01)) continue;
        total++;
        if ((readUInt(pair[1], 9, 4, endian) & 0xffff) <= maxId) valid++;
        if (total >= 2000) break;
      }
      return total ? valid / total : 0;
    }

    var best = 4096, bestScore = -1;
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (relBuf.length % c !== 0) continue;
      var s = score(c, maxTokenId(c));
      if (s > bestScore || (s === bestScore && c < best)) { bestScore = s; best = c; }
    }
    return best;
  }

  function Neo4jStoreParser(files, options) {
    options = options || {};
    this.files = files;
    this.endian = options.endian || '>';
    this.pageSize = options.pageSize || choosePageSize(files, this.endian);

    this.propKeys = new D.TokenManager(files, 'neostore.propertystore.db.index',
      'neostore.propertystore.db.index.keys', { isProp: true, endian: this.endian, pageSize: this.pageSize });
    this.labels = new D.TokenManager(files, 'neostore.labeltokenstore.db',
      'neostore.labeltokenstore.db.names', { endian: this.endian, pageSize: this.pageSize });
    this.relTypes = new D.TokenManager(files, 'neostore.relationshiptypestore.db',
      'neostore.relationshiptypestore.db.names', { endian: this.endian, pageSize: this.pageSize });
    this.props = new D.PropertyManager(files, this.propKeys, { endian: this.endian, pageSize: this.pageSize });
  }

  Neo4jStoreParser.prototype.parseNodes = function* (limit) {
    var buf = this.files.get('neostore.nodestore.db');
    if (!buf) return;
    var reader = new R.FixedRecordReader(buf, 15, this.pageSize);
    var count = 0;
    for (var pair of reader.iterRecords()) {
      var recordId = pair[0], data = pair[1];
      var header = data[0];
      if (!(header & 0x01)) continue;

      var nextRaw = readUInt(data, 5, 4, this.endian);
      var nextProp = nextRaw === END ? null : nextRaw + (header >> 4 & 0x0f) * 0x100000000;

      var labelsBits = BigInt(readUInt(data, 9, 4, this.endian)) | (BigInt(data[13]) << 32n);
      var nodeLabels = [];
      if (!(labelsBits & 0x8000000000n)) {
        var cnt = Number((labelsBits >> 36n) & 0xfn);
        if (cnt > 0 && cnt <= 7) {
          var bitsPer = Math.floor(36 / cnt);
          var mask = (1n << BigInt(bitsPer)) - 1n;
          for (var i = 0; i < cnt; i++) {
            var labelId = Number((labelsBits >> BigInt(i * bitsPer)) & mask);
            var name = this.labels.getTokenName(labelId);
            if (name && name.indexOf('ID:') !== 0) nodeLabels.push(name);
          }
        }
      }

      yield {
        type: 'node',
        id: recordId,
        labels: nodeLabels,
        properties: this.props.getProperties(nextProp)
      };
      count++;
      if (limit && count >= limit) break;
    }
  };

  Neo4jStoreParser.prototype.parseRelationships = function* (limit) {
    var buf = this.files.get('neostore.relationshipstore.db');
    if (!buf) return;
    var reader = new R.FixedRecordReader(buf, 34, this.pageSize);
    var count = 0;
    for (var pair of reader.iterRecords()) {
      var recordId = pair[0], data = pair[1];
      var header = data[0];
      if (!(header & 0x01)) continue;

      var startLow = readUInt(data, 1, 4, this.endian);
      var endLow = readUInt(data, 5, 4, this.endian);
      var typeAndBits = readUInt(data, 9, 4, this.endian);
      var nextRaw = readUInt(data, 29, 4, this.endian);

      var nextProp = nextRaw === END ? null : nextRaw + (header >> 4 & 0x0f) * 0x100000000;
      yield {
        type: 'relationship',
        id: recordId,
        relType: this.relTypes.getTokenName(typeAndBits & 0xffff),
        startNode: startLow + (header & 0x0e) * 0x80000000,
        endNode: endLow + (typeAndBits & 0x70000000) * 16,
        properties: this.props.getProperties(nextProp)
      };
      count++;
      if (limit && count >= limit) break;
    }
  };

  Neo4jStoreParser.prototype.stats = function () {
    return {
      pageSize: this.pageSize,
      labelNames: Array.from(this.labels.tokens.values()).filter(Boolean),
      relTypeNames: Array.from(this.relTypes.tokens.values()).filter(Boolean),
      propKeyNames: Array.from(this.propKeys.tokens.values()).filter(Boolean),
      storeFiles: Array.from(this.files.keys()).sort()
    };
  };

  /** 只解析关系的两端和类型（不读属性），用于关系图。 */
  Neo4jStoreParser.prototype.parseRelationshipsLight = function* () {
    var buf = this.files.get('neostore.relationshipstore.db');
    if (!buf) return;
    var reader = new R.FixedRecordReader(buf, 34, this.pageSize);
    for (var pair of reader.iterRecords()) {
      var recordId = pair[0], data = pair[1];
      var header = data[0];
      if (!(header & 0x01)) continue;
      var endLow = readUInt(data, 5, 4, this.endian);
      var typeAndBits = readUInt(data, 9, 4, this.endian);
      yield {
        id: recordId,
        relType: this.relTypes.getTokenName(typeAndBits & 0xffff),
        startNode: readUInt(data, 1, 4, this.endian) + (header & 0x0e) * 0x80000000,
        endNode: endLow + (typeAndBits & 0x70000000) * 16
      };
    }
  };

  /** 构建查询索引：
   *  - labels: 所有标签
   *  - propsByLabel: 每个标签下出现过的属性 key
   *  - nodes: 节点数组
   *  - relationships: 关系两端（图视图用）
   */
  function buildIndex(files, options, onProgress) {
    var parser = new Neo4jStoreParser(files, options);
    var nodes = [];
    var propsByLabel = new Map();   // label -> Set<propKey>
    var propValueTypes = new Map(); // propKey -> Set<typeof>
    var labelCount = new Map();

    var total = 0;
    for (var n of parser.parseNodes()) {
      nodes.push(n);
      total++;
      for (var li = 0; li < n.labels.length; li++) {
        var lb = n.labels[li];
        labelCount.set(lb, (labelCount.get(lb) || 0) + 1);
        var set = propsByLabel.get(lb);
        if (!set) { set = new Set(); propsByLabel.set(lb, set); }
        for (var pk in n.properties) {
          set.add(pk);
          if (!propValueTypes.has(pk)) propValueTypes.set(pk, new Set());
          propValueTypes.get(pk).add(typeof n.properties[pk]);
        }
      }
      if (onProgress && total % 500 === 0) onProgress(total);
    }

    var stats = parser.stats();

    // 关系：解析两端 + 类型，供关系图使用
    var relationships = [];
    for (var rel of parser.parseRelationshipsLight()) relationships.push(rel);

    return {
      nodes: nodes,
      relationships: relationships,
      labels: Array.from(propsByLabel.keys()).sort(),
      propsByLabel: propsByLabel,
      propValueTypes: propValueTypes,
      labelCount: labelCount,
      stats: stats,
      totalNodes: nodes.length,
      relCount: relationships.length
    };
  }

  N4J.parser = {
    choosePageSize: choosePageSize,
    Neo4jStoreParser: Neo4jStoreParser,
    buildIndex: buildIndex
  };
})(typeof self !== 'undefined' ? self : this);
