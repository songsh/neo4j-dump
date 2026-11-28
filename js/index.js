'use strict';

const path = require('path');
const fs = require('fs');
const { readDump, extractDump } = require('./lib/format');
const { Neo4jStoreParser } = require('./lib/parser');

/** 解析 Neo4j dump，返回 { meta, nodes, relationships }。
 *  注意：默认全量读入内存，大 dump 请用 streamDump。 */
function parseDump(dumpPath, options = {}) {
  const { format, dir, files, entries } = readDump(dumpPath);
  const parser = new Neo4jStoreParser(files, options);
  const nodes = [];
  const relationships = [];
  for (const n of parser.parseNodes({ limit: options.nodeLimit ?? null })) nodes.push(n);
  for (const r of parser.parseRelationships({ limit: options.relLimit ?? null })) relationships.push(r);
  return {
    meta: {
      source: path.resolve(dumpPath),
      format,
      storeDir: dir,
      tarEntries: entries.length,
      storeFiles: [...files.keys()],
      ...parser.stats(),
    },
    nodes,
    relationships,
  };
}

/** 流式解析：依次 yield node / relationship，避免全量内存占用。 */
function* streamDump(dumpPath, options = {}) {
  const { files } = readDump(dumpPath);
  const parser = new Neo4jStoreParser(files, options);
  yield* parser.parseNodes({ limit: options.nodeLimit ?? null });
  yield* parser.parseRelationships({ limit: options.relLimit ?? null });
}

/** 只检查 dump 结构，不做完整解析（快速预览）。 */
function inspectDump(dumpPath, options = {}) {
  const { format, dir, files, entries } = readDump(dumpPath);
  const parser = new Neo4jStoreParser(files, options);
  const sizes = {};
  for (const [name, buf] of files) sizes[name] = buf.length;
  return {
    format,
    storeDir: dir,
    tarEntries: entries.length,
    storeFileSizes: sizes,
    ...parser.stats(),
  };
}

/** 导出为 JSON / JSONL / CSV。 */
function exportDump(dumpPath, outputPath, options = {}) {
  const fmt = (options.format || path.extname(outputPath).slice(1) || 'json').toLowerCase();
  const data = parseDump(dumpPath, options);

  if (fmt === 'json') {
    fs.writeFileSync(outputPath, JSON.stringify(data, null, options.pretty === false ? 0 : 2));
  } else if (fmt === 'jsonl') {
    const lines = [
      ...data.nodes.map((n) => JSON.stringify(n)),
      ...data.relationships.map((r) => JSON.stringify(r)),
    ];
    fs.writeFileSync(outputPath, lines.join('\n') + '\n');
  } else if (fmt === 'csv') {
    const base = outputPath.replace(/\.csv$/i, '');
    const esc = (v) => {
      const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const nodeLines = ['id,labels,properties'];
    for (const n of data.nodes) {
      nodeLines.push(`${n.id},${esc(n.labels.join('|'))},${esc(n.properties)}`);
    }
    fs.writeFileSync(`${base}.nodes.csv`, nodeLines.join('\n') + '\n');
    const relLines = ['id,type,start,end,properties'];
    for (const r of data.relationships) {
      relLines.push(`${r.id},${esc(r.relType)},${r.startNode},${r.endNode},${esc(r.properties)}`);
    }
    fs.writeFileSync(`${base}.relationships.csv`, relLines.join('\n') + '\n');
  } else {
    throw new Error(`不支持的导出格式: ${fmt}`);
  }
  return { format: fmt, outputPath, nodes: data.nodes.length, relationships: data.relationships.length };
}

module.exports = {
  parseDump, streamDump, inspectDump, exportDump,
  readDump, extractDump, Neo4jStoreParser,
};
