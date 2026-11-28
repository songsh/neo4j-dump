# neo4jlike — Neo4j dump 浏览器查询

在浏览器里直接打开 Neo4j `.dump` 文件并查询节点，**不需要 Neo4j 实例、不需要后端、文件不上传**。

## 功能

- 拖拽 / 点击上传 `.dump`，自动识别 `DZV1`（Zstandard）与 `DGV1`（Gzip）
- 解析 `neostore.*` 存储文件，还原节点、标签、属性
- 三个筛选控件：
  1. **类（Label）** 下拉框 —— 列出 dump 中所有标签，带节点数
  2. **属性** 下拉框 —— 随所选类联动，列出该类下所有属性
  3. **查询文本** —— 输入关键词，匹配所选属性值（不区分大小写），命中处高亮
- 结果以 **ECharts 关系图**展示（力导向布局，可缩放/拖拽，悬停看属性），也可切到表格查看明细
- **点击任意节点**即只显示该节点与它有关联的节点，可继续点邻居继续钻取；点空白处或「返回全图」退出
- 图视图可一键「显示关联节点」，为全部命中节点展开一跳邻居
- 属性值自动修复常见的 UTF-8/latin1 双重编码乱码（如 `ä¸¥é` → `严重`）

## 使用

直接双击 `index.html` 用 Chrome / Edge 打开即可（`file://` 已验证可用）。

也可以起一个本地服务器：

```bash
cd D:/work2/neo4jlike
python -m http.server 8765
# 打开 http://127.0.0.1:8765/index.html
```

然后拖入 `data/龙门寺本体.dump` 试跑。

## 目录

```
neo4jlike/
├── index.html            页面
├── css/style.css         样式
├── js/
│   ├── n4j-format.js     dump 解包：zstd/gzip 解压 → tar → neostore 文件
│   ├── n4j-reader.js     二进制读取：定长记录、动态存储、mojibake 修复
│   ├── n4j-decoder.js    token 表、属性类型、短字符串位压缩解码
│   ├── n4j-parser.js     节点/关系解析 + 查询索引构建
│   ├── app.js            界面逻辑
│   ├── cli.js            （Node CLI 版，独立使用）
│   └── lib/              （Node CLI 版的解析核心）
├── vendor/
│   ├── fzstd.js          浏览器端纯 JS zstd 解压
│   └── echarts.min.js    关系图渲染
└── data/                 存放 dump 样本
```

## 解析原理

```
dump 文件
├─ 4 字节魔数 "DZV1"
├─ Zstandard 压缩流
│   └─ 解压后：[24 字节 Neo4j 头][tar 归档]
│        └─ neostore.nodestore.db / relationshipstore.db / propertystore.db* / *tokenstore*
```

- store 文件按页组织（页大小 4096/8192/16384，自动探测），页内定长记录紧密排列
- 节点记录 15 字节、关系记录 34 字节、属性记录 41 字节
- 标签 / 关系类型 / 属性 key 经 token store 映射 id → 名称
- 64 位属性块用 BigInt 位运算，避免 JS Number 精度丢失
- 短字符串（属性内联）按 codec 做变长位解码

## 已知限制

- 只解析节点（关系仅取两端与类型用于画图）；需要关系属性请用 `js/cli.js`
- 关系图单次最多渲染 300 个节点（按关联数取前 300），超出会在图上提示
- 属性 key 名缺失时显示为 `ID:xxx`，界面默认隐藏这些列，但仍参与全文查询
- 部分 dump 的字符串在源头就被截断（如 `状态稳定，不?`），`?` 表示缺失字节
- 不还原索引、约束、全文索引
- 大 dump（解压后数百 MB）会占用较多内存，建议先用小样本验证

## Node CLI（可选）

`js/` 下同时保留了 Node 版解析器，可批量导出：

```bash
cd js
node cli.js inspect  ../data/龙门寺本体.dump
node cli.js parse    ../data/龙门寺本体.dump -o out.jsonl
node cli.js parse    ../data/龙门寺本体.dump -o out.csv
```
