# neo4j-dump-parser

纯 JavaScript 解析 Neo4j 4.x/5.x `.dump` 文件，**无需启动 Neo4j 实例**。

支持 DZV1（Zstandard）与 DGV1（Gzip）容器，直接读取 `neostore.*` 存储文件，还原节点、关系、标签、属性。

## 环境要求

- **Node.js >= 22**（内置 `zlib.zstdDecompressSync`）
- Node 18~21：安装 `npm i fzstd` 作为 zstd 降级方案

## 快速开始

```bash
# 查看 dump 结构（页大小、token 表、store 文件）
node cli.js inspect neo4j.dump

# 预览前 10 个节点和关系
node cli.js sample neo4j.dump --limit 10

# 完整解析导出
node cli.js parse neo4j.dump -o out.json --pretty
node cli.js parse neo4j.dump -o out.jsonl
node cli.js parse neo4j.dump -o out.csv          # 生成 out.nodes.csv + out.relationships.csv

# 只解包 neostore 文件
node cli.js extract neo4j.dump --dir ./store
```

## 作为库使用

```js
const { parseDump, streamDump, inspectDump, extractDump } = require('./index');

const result = parseDump('neo4j.dump');
console.log(result.meta.pageSize);
console.log(result.nodes.length, result.relationships.length);
console.log(result.nodes[0]);
// { type:'node', id:0, labels:['Movie'], properties:{ title:'Toy Story', year:1995, ... } }

// 大文件用流式，避免全量内存
for (const record of streamDump('big.dump')) {
  // node 或 relationship
}

const info = inspectDump('neo4j.dump');
extractDump('neo4j.dump', './store');
```

## 输出结构

```js
{
  meta: { format, storeDir, pageSize, storeFiles, labelNames, relTypeNames, propKeyNames, ... },
  nodes: [
    { type: 'node', id, labels: string[], properties: object }
  ],
  relationships: [
    { type: 'relationship', id, relType, startNode, endNode, properties: object }
  ]
}
```

支持的属性类型：boolean、byte、short、int、long、float、double、char、string（动态存储）、short-string（Neo4j 位压缩）。

## dump 格式说明

```
Neo4j .dump (DZV1)
├─ 4 bytes  "DZV1" 魔数
├─ Zstandard 压缩流
│   └─ 解压后: [24 bytes Neo4j 头][tar 归档]
│        └─ neostore.nodestore.db / neostore.relationshipstore.db /
│           neostore.propertystore.db* / *tokenstore* / ...
```

解析要点：
- store 记录按页组织（页大小 4096/8192/16384 自动探测），页内定长记录紧密排列
- 节点记录 15 字节，关系记录 34 字节，属性记录 41 字节
- 标签 / 关系类型 / 属性 key 都通过 token store 映射 id→名称
- 64 位属性块用 BigInt 位运算解码，避免 JS Number 精度丢失

## 已知限制

- 不还原索引、约束、全文索引（这些在 schema store 中，需手工重建）
- 属性 key 的 id 超出 token 表时显示为 `ID:<数字>`（与 Python 参考实现行为一致）
- 空间 / 时间类型按字节解码，可能需按业务再转换

## 验证

已用两个真实 dump 样本与 Python 参考实现（GrafitoDB 的 `Neo4jStoreParser`）逐项对比，节点数、关系数、标签/关系类型分布、全部属性字段完全一致：
- `recommendations-5.26.dump`：28,863 节点 / 166,261 关系
- `twitter-v2-50.dump`：43,325 节点 / 56,403 关系
