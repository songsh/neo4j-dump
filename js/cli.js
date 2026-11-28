#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const api = require('./index');

function usage() {
  console.log(`Neo4j dump 解析工具 (JavaScript)

用法:
  node cli.js <命令> <dump文件> [选项]

命令:
  inspect   查看 dump 结构、页大小、token 表（最快）
  extract   解包出 neostore.* 文件到目录
  parse     解析并导出节点/关系
  sample    只解析前 N 个节点/关系做预览

选项:
  -o, --output <file>     输出文件
  -f, --format <fmt>      json | jsonl | csv （默认按扩展名推断）
      --nodes <n>         最多解析 N 个节点
      --rels <n>          最多解析 N 个关系
      --limit <n>         同时限制节点与关系数量（sample 默认 10）
      --dir <dir>         extract 的目标目录
      --compact           JSON 不缩进
      --pretty            打印人类可读摘要

示例:
  node cli.js inspect neo4j.dump
  node cli.js sample neo4j.dump --limit 5
  node cli.js parse neo4j.dump -o out.json --pretty
  node cli.js parse neo4j.dump -o out.jsonl
  node cli.js parse neo4j.dump -o out.csv
  node cli.js extract neo4j.dump --dir ./store
`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') args.output = argv[++i];
    else if (a === '-f' || a === '--format') args.format = argv[++i];
    else if (a === '--nodes') args.nodes = parseInt(argv[++i], 10);
    else if (a === '--rels') args.rels = parseInt(argv[++i], 10);
    else if (a === '--limit') { args.nodes = parseInt(argv[++i], 10); args.rels = args.nodes; }
    else if (a === '--dir') args.dir = argv[++i];
    else if (a === '--compact') args.compact = true;
    else if (a === '--pretty') args.pretty = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else args._.push(a);
  }
  return args;
}

function printSummary(result) {
  console.log(`格式: ${result.meta.format}`);
  console.log(`页大小: ${result.meta.pageSize} bytes`);
  console.log(`store 文件: ${result.meta.storeFiles.length} 个`);
  console.log(`标签 token: ${result.meta.labelTokens} (${result.meta.labelNames.join(', ') || '无'})`);
  console.log(`关系类型 token: ${result.meta.relTypeTokens} (${result.meta.relTypeNames.join(', ') || '无'})`);
  console.log(`属性 key token: ${result.meta.propKeyTokens} (${result.meta.propKeyNames.join(', ') || '无'})`);
  console.log(`节点: ${result.nodes.length}`);
  console.log(`关系: ${result.relationships.length}`);
  if (result.nodes.length) {
    console.log('\n节点示例:');
    for (const n of result.nodes.slice(0, 3)) console.log(' ', JSON.stringify(n));
  }
  if (result.relationships.length) {
    console.log('\n关系示例:');
    for (const r of result.relationships.slice(0, 3)) console.log(' ', JSON.stringify(r));
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, dumpPath] = args._;
  if (args.help || !cmd) return usage();

  if (!fs.existsSync(dumpPath)) {
    console.error(`文件不存在: ${dumpPath}`);
    process.exit(1);
  }

  try {
    switch (cmd) {
      case 'inspect': {
        const info = api.inspectDump(dumpPath);
        console.log(JSON.stringify(info, null, 2));
        break;
      }
      case 'extract': {
        const dir = args.dir || path.join(process.cwd(), 'neostore');
        const r = api.extractDump(dumpPath, dir);
        console.log(`已解包 ${r.count} 个 neostore 文件到 ${dir}`);
        break;
      }
      case 'parse': {
        if (!args.output) { console.error('parse 需要 -o 指定输出文件'); process.exit(1); }
        const r = api.exportDump(dumpPath, args.output, {
          format: args.format,
          nodeLimit: args.nodes ?? null,
          relLimit: args.rels ?? null,
          pretty: !args.compact,
        });
        console.log(`导出完成: ${r.outputPath} (${r.format})`);
        console.log(`节点 ${r.nodes} 条，关系 ${r.relationships} 条`);
        break;
      }
      case 'sample': {
        const limit = args.nodes ?? 10;
        const result = api.parseDump(dumpPath, { nodeLimit: limit, relLimit: args.rels ?? limit });
        if (args.output) {
          fs.writeFileSync(args.output, JSON.stringify(result, null, 2));
          console.log(`已写入 ${args.output}`);
        }
        printSummary(result);
        break;
      }
      default:
        console.error(`未知命令: ${cmd}`);
        usage();
        process.exit(1);
    }
  } catch (e) {
    console.error(`错误: ${e.message}`);
    if (process.env.DEBUG) console.error(e.stack);
    process.exit(1);
  }
}

main();
