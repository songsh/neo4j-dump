/* Neo4j dump 查询界面 */
(function () {
  'use strict';

  var $ = function (sel) { return document.querySelector(sel); };
  var PAGE_SIZE = 100;

  var state = {
    index: null,
    meta: null,
    results: [],
    page: 0,
    query: '',
    searchTimer: null,
    view: 'graph',
    showNeighbors: false,
    focusId: null,
    chart: null
  };

  var el = {};

  function cacheEls() {
    el.dropZone = $('#dropZone');
    el.fileInput = $('#fileInput');
    el.status = $('#status');
    el.meta = $('#meta');
    el.controls = $('#controls');
    el.labelSel = $('#labelSel');
    el.propSel = $('#propSel');
    el.queryInput = $('#queryInput');
    el.clearBtn = $('#clearBtn');
    el.resultInfo = $('#resultInfo');
    el.tableWrap = $('#tableWrap');
    el.pager = $('#pager');
    el.overlay = $('#overlay');
    el.overlayText = $('#overlayText');
    el.chartWrap = $('#chartWrap');
    el.chart = $('#chart');
    el.chartEmpty = $('#chartEmpty');
    el.chartNotice = $('#chartNotice');
    el.noticeText = $('#noticeText');
    el.noticeBack = $('#noticeBack');
    el.tabGraph = $('#tabGraph');
    el.tabTable = $('#tabTable');
    el.neighborBtn = $('#neighborBtn');
  }

  function setStatus(text, busy, isError) {
    el.status.textContent = text;
    el.status.className = 'status' + (isError ? ' error' : '') + (busy ? ' busy' : '');
  }

  function showOverlay(show, text) {
    el.overlay.classList.toggle('hidden', !show);
    if (text) el.overlayText.textContent = text;
  }

  function nextFrame() {
    return new Promise(function (resolve) { setTimeout(resolve, 30); });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function highlight(value, q) {
    var s = value == null ? '' : String(value);
    if (!q) return escapeHtml(s);
    var idx = s.toLowerCase().indexOf(q);
    if (idx === -1) return escapeHtml(s);
    return escapeHtml(s.slice(0, idx)) +
      '<mark>' + escapeHtml(s.slice(idx, idx + q.length)) + '</mark>' +
      escapeHtml(s.slice(idx + q.length));
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function addOption(select, value, label) {
    var opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    select.appendChild(opt);
  }

  /* ---------- 文件处理 ---------- */

  async function handleFile(file) {
    if (!file) return;
    if (state.index) {
      state.index = null;
      state.results = [];
    }
    showOverlay(true, '读取文件…');
    setStatus('读取文件 ' + file.name + ' (' + formatBytes(file.size) + ') …', true);
    try {
      var ab = await file.arrayBuffer();
      var u8 = new Uint8Array(ab);

      showOverlay(true, '解压 dump（zstd）…');
      setStatus('解压中…', true);
      await nextFrame();
      var dump = await N4J.format.readDump(u8);

      showOverlay(true, '解析 neostore（' + dump.files.size + ' 个文件）…');
      setStatus('解析 neostore …', true);
      await nextFrame();

      var idx = N4J.parser.buildIndex(dump.files, {}, function (count) {
        el.overlayText.textContent = '解析节点 ' + count + ' …';
      });

      state.index = idx;
      state.meta = {
        fileName: file.name,
        fileSize: file.size,
        format: dump.format,
        storeFiles: dump.files.size,
        tarEntries: dump.entries.length,
        rawBytes: dump.raw.length
      };

      renderMeta();
      fillLabels();
      el.controls.classList.remove('disabled');
      showOverlay(false);
      setStatus('就绪：' + idx.totalNodes + ' 个节点，' + idx.relCount + ' 条关系', false);
      runQuery();
    } catch (e) {
      showOverlay(false);
      setStatus('解析失败：' + e.message, false, true);
      console.error(e);
      el.meta.innerHTML = '';
      el.controls.classList.add('disabled');
    }
  }

  /** 展示文件与解析统计的小卡片。 */
  function renderMeta() {
    var m = state.meta, idx = state.index;
    var items = [
      ['文件', m.fileName],
      ['大小', formatBytes(m.fileSize) + '（解压后 ' + formatBytes(m.rawBytes) + '）'],
      ['格式', m.format],
      ['页大小', idx.stats.pageSize + ' 字节'],
      ['节点', idx.totalNodes],
      ['关系', idx.relCount],
      ['标签', idx.labels.length],
      ['store 文件', m.storeFiles + ' 个']
    ];
    el.meta.innerHTML = items.map(function (it) {
      return '<div class="meta-item"><span class="k">' + escapeHtml(it[0]) +
        '</span><span class="v">' + escapeHtml(it[1]) + '</span></div>';
    }).join('');
  }

  /* ---------- 下拉框 ---------- */

  function fillLabels() {
    var sel = el.labelSel;
    sel.innerHTML = '';
    addOption(sel, '__ALL__', '全部类（' + state.index.totalNodes + '）');
    state.index.labels.forEach(function (lb) {
      var n = state.index.labelCount.get(lb) || 0;
      addOption(sel, lb, lb + '（' + n + '）');
    });
    sel.value = '__ALL__';
    fillProps();
  }

  function allPropertyKeys() {
    var set = new Set();
    state.index.propsByLabel.forEach(function (s) {
      s.forEach(function (p) { set.add(p); });
    });
    return Array.from(set).sort();
  }

  /** ID:xxx 是属性 key 名缺失的占位（Neo4j token 表未命名），默认不展示为列。 */
  function isUnnamedProp(p) { return p.indexOf('ID:') === 0; }

  function fillProps() {
    var lb = el.labelSel.value;
    var sel = el.propSel;
    var props;
    if (lb === '__ALL__') {
      props = allPropertyKeys();
    } else {
      props = Array.from(state.index.propsByLabel.get(lb) || []).sort();
    }
    var named = props.filter(function (p) { return !isUnnamedProp(p); });
    var unnamed = props.length - named.length;

    sel.innerHTML = '';
    addOption(sel, '__ALL__', '全部属性（' + named.length + '）');
    named.forEach(function (p) { addOption(sel, p, p); });
    sel.value = '__ALL__';

    var hint = $('#propHint');
    if (hint) {
      hint.textContent = unnamed > 0
        ? '另有 ' + unnamed + ' 个未命名属性（ID:xxx）已隐藏，仍参与全文查询'
        : '';
    }
  }

  /* ---------- 查询 ---------- */

  function runQuery() {
    if (!state.index) return;
    var lb = el.labelSel.value;
    var prop = el.propSel.value;
    var q = (el.queryInput.value || '').trim().toLowerCase();
    state.query = q;

    var nodes = state.index.nodes;
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (lb !== '__ALL__' && n.labels.indexOf(lb) === -1) continue;

      if (prop !== '__ALL__') {
        var v = n.properties[prop];
        if (v === undefined) continue;
        if (q && String(v).toLowerCase().indexOf(q) === -1) continue;
      } else if (q) {
        var hit = false;
        for (var k in n.properties) {
          if (String(n.properties[k]).toLowerCase().indexOf(q) !== -1) { hit = true; break; }
        }
        if (!hit) continue;
      }
      out.push(n);
    }

    state.results = out;
    state.page = 0;
    state.focusId = null;
    renderResult();
  }

  function renderResult() {
    updateResultInfo();
    if (state.view === 'graph') renderChart();
    else renderTable();
  }

  function updateResultInfo() {
    var total = state.results.length;
    el.resultInfo.innerHTML = '匹配 <strong>' + total + '</strong> 个节点' +
      (state.index ? '<span class="muted"> · 共 ' + state.index.totalNodes + ' 个 · ' +
        state.index.relCount + ' 条关系</span>' : '');
  }

  function computeColumns() {
    var lb = el.labelSel.value;
    if (lb !== '__ALL__') {
      return Array.from(state.index.propsByLabel.get(lb) || [])
        .filter(function (p) { return !isUnnamedProp(p); })
        .sort();
    }
    // 全部类：按命中频率取前 8 个已命名属性
    var freq = new Map();
    state.results.forEach(function (n) {
      for (var k in n.properties) freq.set(k, (freq.get(k) || 0) + 1);
    });
    return Array.from(freq.entries())
      .filter(function (e) { return !isUnnamedProp(e[0]); })
      .sort(function (a, b) { return b[1] - a[1]; })
      .slice(0, 8)
      .map(function (e) { return e[0]; });
  }

  function cellText(v) {
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    return String(v);
  }

  function renderTable() {
    var total = state.results.length;
    var q = state.query;
    var lb = el.labelSel.value;

    updateResultInfo();

    if (!total) {
      el.tableWrap.innerHTML = '<div class="empty">没有匹配的节点。试试换一个类、属性或关键词。</div>';
      el.pager.innerHTML = '';
      return;
    }

    var cols = computeColumns();
    var start = state.page * PAGE_SIZE;
    var rows = state.results.slice(start, start + PAGE_SIZE);

    var html = ['<table><thead><tr><th class="col-id">ID</th><th class="col-labels">标签</th>'];
    cols.forEach(function (c) { html.push('<th title="' + escapeHtml(c) + '">' + escapeHtml(c) + '</th>'); });
    html.push('</tr></thead><tbody>');

    rows.forEach(function (n) {
      html.push('<tr><td class="col-id">' + n.id + '</td>');
      html.push('<td class="col-labels">' + n.labels.map(function (l) {
        return '<span class="chip' + (l === lb ? ' chip-on' : '') + '">' + escapeHtml(l) + '</span>';
      }).join('') + '</td>');
      cols.forEach(function (c) {
        var v = n.properties[c];
        var text = cellText(v);
        if (v !== undefined && q) {
          html.push('<td class="has-value" title="' + escapeHtml(text) + '">' + highlight(text, q) + '</td>');
        } else if (v !== undefined) {
          html.push('<td class="has-value" title="' + escapeHtml(text) + '">' + escapeHtml(text) + '</td>');
        } else {
          html.push('<td class="empty-cell"></td>');
        }
      });
      html.push('</tr>');
    });
    html.push('</tbody></table>');
    el.tableWrap.innerHTML = html.join('');
    renderPager(total);
  }

  /* ---------- 图视图（ECharts） ---------- */

  /** 取节点最具区分度的标签：跳过 Resource / owl__ / rdfs__ 等通用标签。 */
  function mainLabelOf(n) {
    var generic = /^(Resource|owl__|rdfs__|rdf__|ns0__Schema|_)/;
    var specific = n.labels.filter(function (l) { return !generic.test(l); });
    if (specific.length) return specific[0];
    return n.labels.length ? n.labels[n.labels.length - 1] : '未分类';
  }

  function nodeDisplayName(n) {
    var p = n.properties;
    var keys = ['name', 'title', 'rdfs__label', 'label', 'uri', 'ns0__名称'];
    for (var i = 0; i < keys.length; i++) {
      var v = p[keys[i]];
      if (v != null && String(v).trim()) return String(v).slice(0, 16);
    }
    for (var k in p) {
      var s = p[k];
      if (typeof s === 'string' && s.length <= 28 && !/^https?:/i.test(s)) return s.slice(0, 16);
    }
    return '#' + n.id;
  }

  function ensureChart() {
    if (state.chart) return true;
    if (!window.echarts) { setStatus('ECharts 未加载（vendor/echarts.min.js）', false, true); return false; }
    state.chart = window.echarts.init(el.chart, null, { renderer: 'canvas' });
    state.chart.on('click', onChartClick);
    state.chart.getZr().on('click', onZrClick);
    return true;
  }

  /** 点击节点：只显示该节点与它有关联的节点；再次点击同一节点或点空白返回。 */
  function onChartClick(params) {
    if (params.dataType !== 'node') return;
    var id = params.data && params.data.value;
    if (id == null) return;
    state.focusId = (state.focusId === id) ? null : id;
    renderChart();
  }

  function onZrClick(e) {
    if (e.target) return;            // 点在节点/边上，交给 click 处理
    if (state.focusId == null) return;
    state.focusId = null;
    renderChart();
  }

  var MAX_CHART_NODES = 300;

  /** 结果节点 + 一跳邻居。 */
  function expandNeighbors(results) {
    var byId = new Map();
    state.index.nodes.forEach(function (n) { byId.set(n.id, n); });
    var picked = new Map();
    results.forEach(function (n) { picked.set(n.id, { node: n, hit: true }); });
    var resultIds = new Set(results.map(function (n) { return n.id; }));
    state.index.relationships.forEach(function (r) {
      if (resultIds.has(r.startNode) && !picked.has(r.endNode) && byId.has(r.endNode)) {
        picked.set(r.endNode, { node: byId.get(r.endNode), hit: false });
      }
      if (resultIds.has(r.endNode) && !picked.has(r.startNode) && byId.has(r.startNode)) {
        picked.set(r.startNode, { node: byId.get(r.startNode), hit: false });
      }
    });
    return Array.from(picked.values());
  }

  /** 以某个节点为中心，取它 + 全部直接关联节点。 */
  function focusItems(nodeId) {
    var byId = new Map();
    state.index.nodes.forEach(function (n) { byId.set(n.id, n); });
    var center = byId.get(nodeId);
    if (!center) return [];
    var items = [{ node: center, hit: true, focus: true }];
    var seen = new Set([nodeId]);
    state.index.relationships.forEach(function (r) {
      var other = null;
      if (r.startNode === nodeId) other = r.endNode;
      else if (r.endNode === nodeId) other = r.startNode;
      if (other == null || seen.has(other) || !byId.has(other)) return;
      seen.add(other);
      items.push({ node: byId.get(other), hit: false });
    });
    return items;
  }

  function renderChart() {
    var base = state.results;
    el.chartNotice.classList.add('hidden');
    el.noticeBack.classList.add('hidden');

    if (!base.length) {
      el.chart.classList.add('hidden');
      el.chartEmpty.classList.remove('hidden');
      if (state.chart) state.chart.clear();
      el.pager.innerHTML = '';
      return;
    }
    el.chartEmpty.classList.add('hidden');
    el.chart.classList.remove('hidden');
    if (!ensureChart()) return;
    state.chart.resize();

    // 取图数据：聚焦某节点 > 展开邻居 > 仅命中节点
    var items;
    if (state.focusId != null) {
      items = focusItems(state.focusId);
      if (!items.length) { state.focusId = null; items = base.map(function (n) { return { node: n, hit: true }; }); }
    } else if (state.showNeighbors) {
      items = expandNeighbors(base);
    } else {
      items = base.map(function (n) { return { node: n, hit: true }; });
    }

    var itemIds = new Set();
    items.forEach(function (it) { itemIds.add(it.node.id); });

    // 度数（仅统计当前图内两端都存在的关系）
    var deg = new Map();
    state.index.relationships.forEach(function (r) {
      if (itemIds.has(r.startNode) && itemIds.has(r.endNode)) {
        deg.set(r.startNode, (deg.get(r.startNode) || 0) + 1);
        deg.set(r.endNode, (deg.get(r.endNode) || 0) + 1);
      }
    });

    var notice = '';
    if (items.length > MAX_CHART_NODES) {
      items = items.slice().sort(function (a, b) {
        if (!!a.focus !== !!b.focus) return a.focus ? -1 : 1;
        if (a.hit !== b.hit) return a.hit ? -1 : 1;
        return (deg.get(b.node.id) || 0) - (deg.get(a.node.id) || 0) || a.node.id - b.node.id;
      }).slice(0, MAX_CHART_NODES);
      notice = '节点较多，仅展示关联最多的 ' + MAX_CHART_NODES + ' 个（共 ' + base.length +
        ' 个命中）。选择具体类或输入关键词可缩小范围。';
    }

    var indexById = new Map();
    items.forEach(function (it, i) { indexById.set(it.node.id, i); });

    var cats = [];
    var catMap = new Map();
    function catIndex(lb) {
      if (!catMap.has(lb)) { catMap.set(lb, cats.length); cats.push({ name: lb }); }
      return catMap.get(lb);
    }

    var data = items.map(function (it) {
      var n = it.node;
      var d = deg.get(n.id) || 0;
      var short = nodeDisplayName(n);
      var isFocus = state.focusId != null && n.id === state.focusId;
      var size = isFocus
        ? 40
        : (it.hit ? Math.min(34, 9 + Math.sqrt(d) * 5) : Math.min(24, 9 + Math.sqrt(d) * 3));
      var style = isFocus
        ? { borderColor: '#2563eb', borderWidth: 3 }
        : (it.hit ? { borderColor: '#fff', borderWidth: 1 } : { opacity: 0.72 });
      return {
        // ECharts 用 name 作为节点唯一标识，重名会解析失败，这里保证唯一
        name: short + '#' + n.id,
        _short: short,
        _hit: it.hit,
        _focus: isFocus,
        value: n.id,
        category: catIndex(mainLabelOf(n)),
        symbolSize: size,
        itemStyle: style,
        _n: n
      };
    });

    var links = [];
    state.index.relationships.forEach(function (r) {
      var s = indexById.get(r.startNode);
      var t = indexById.get(r.endNode);
      if (s === undefined || t === undefined) return;
      links.push({ source: data[s].name, target: data[t].name, value: r.relType });
    });

    if (state.focusId != null) {
      var centerName = '#' + state.focusId;
      for (var fi = 0; fi < items.length; fi++) {
        if (items[fi].node.id === state.focusId) { centerName = nodeDisplayName(items[fi].node); break; }
      }
      el.noticeText.textContent = '聚焦「' + centerName + '」· ' + (items.length - 1) + ' 个关联节点';
      el.noticeBack.classList.remove('hidden');
      el.chartNotice.classList.remove('hidden');
    } else {
      if (!links.length && items.length > 1) {
        notice = (notice ? notice + ' ' : '') +
          '这些节点之间没有直接关系。可点「显示关联节点」查看它们的一跳邻居。';
      }
      if (notice) {
        el.noticeText.textContent = notice;
        el.chartNotice.classList.remove('hidden');
      }
    }

    var showLabel = items.length <= 80;
    var smallGraph = items.length <= 60;

    state.chart.setOption({
      animationDurationUpdate: 400,
      tooltip: {
        confine: true,
        backgroundColor: 'rgba(255,255,255,.97)',
        borderColor: '#e3e6ea',
        textStyle: { color: '#1f2328', fontSize: 12 },
        formatter: function (p) {
          if (p.dataType === 'edge') {
            return '<span style="color:#6b7280">' + escapeHtml(p.data.value || '') + '</span>';
          }
          var n = p.data._n;
          var lines = ['<b>' + escapeHtml(p.data._short || p.data.name) + '</b>' +
            '<span style="color:#9ca3af"> #' + n.id + '</span>' +
            (p.data._hit ? '' : ' <span style="color:#9ca3af">（关联节点）</span>')];
          if (n.labels.length) {
            lines.push('<span style="color:#6b7280">标签：</span>' + escapeHtml(n.labels.join(' / ')));
          }
          var cnt = 0;
          for (var k in n.properties) {
            if (cnt >= 8) break;
            var v = n.properties[k];
            var text = typeof v === 'object' ? JSON.stringify(v) : String(v);
            lines.push('<span style="color:#6b7280">' + escapeHtml(k) + '：</span>' +
              escapeHtml(text.slice(0, 60)));
            cnt++;
          }
          var keys = Object.keys(n.properties);
          if (keys.length > cnt) lines.push('<span style="color:#9ca3af">…共 ' + keys.length + ' 个属性</span>');
          return lines.join('<br>');
        }
      },
      legend: [{
        type: 'scroll',
        bottom: 0,
        data: cats.map(function (c) { return c.name; }),
        textStyle: { fontSize: 11, color: '#6b7280' },
        itemWidth: 10,
        itemHeight: 10,
        pageIconColor: '#6b7280',
        pageTextStyle: { color: '#9ca3af' }
      }],
      series: [{
        type: 'graph',
        layout: 'force',
        center: ['50%', '46%'],
        force: {
          repulsion: smallGraph ? 420 : (items.length > 150 ? 120 : 260),
          edgeLength: smallGraph ? [70, 180] : (items.length > 150 ? [20, 70] : [40, 140]),
          gravity: smallGraph ? 0.06 : 0.1,
          friction: 0.2,
          layoutAnimation: true
        },
        roam: true,
        draggable: true,
        categories: cats,
        data: data,
        links: links,
        label: {
          show: showLabel,
          position: 'right',
          fontSize: 10,
          color: '#374151',
          formatter: function (p) { return p.data._short || ''; }
        },
        edgeSymbol: ['none', 'arrow'],
        edgeSymbolSize: 4,
        lineStyle: { color: 'source', opacity: 0.4, width: 1, curveness: 0.08 },
        emphasis: { focus: 'adjacency', lineStyle: { width: 2, opacity: 0.9 } },
        labelLayout: { hideOverlap: true },
        zoom: smallGraph ? 1.05 : 0.8
      }]
    }, true);

    el.pager.innerHTML = '';
  }

  function switchView(view) {
    state.view = view;
    el.tabGraph.classList.toggle('active', view === 'graph');
    el.tabTable.classList.toggle('active', view === 'table');
    el.chartWrap.classList.toggle('hidden', view !== 'graph');
    el.tableWrap.classList.toggle('hidden', view !== 'table');
    el.pager.classList.toggle('hidden', view !== 'table');
    el.neighborBtn.classList.toggle('hidden', view !== 'graph');
    if (!state.index) return;
    if (view === 'graph') {
      renderChart();
      if (state.chart) state.chart.resize();
    } else {
      renderTable();
    }
  }

  function renderPager(total) {
    var pages = Math.ceil(total / PAGE_SIZE);
    if (pages <= 1) { el.pager.innerHTML = ''; return; }
    var p = state.page;
    el.pager.innerHTML =
      '<button data-page="' + (p - 1) + '"' + (p === 0 ? ' disabled' : '') + '>上一页</button>' +
      '<span>第 ' + (p + 1) + ' / ' + pages + ' 页</span>' +
      '<button data-page="' + (p + 1) + '"' + (p >= pages - 1 ? ' disabled' : '') + '>下一页</button>';
  }

  /* ---------- 事件 ---------- */

  function bindEvents() {
    el.dropZone.addEventListener('click', function () { el.fileInput.click(); });
    el.dropZone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); }
    });
    el.fileInput.addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (f) handleFile(f);
      e.target.value = '';
    });

    ['dragenter', 'dragover'].forEach(function (ev) {
      el.dropZone.addEventListener(ev, function (e) {
        e.preventDefault();
        el.dropZone.classList.add('dragging');
      });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      el.dropZone.addEventListener(ev, function (e) {
        e.preventDefault();
        el.dropZone.classList.remove('dragging');
      });
    });
    el.dropZone.addEventListener('drop', function (e) {
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });

    el.labelSel.addEventListener('change', function () {
      fillProps();
      runQuery();
    });
    el.propSel.addEventListener('change', runQuery);

    el.queryInput.addEventListener('input', function () {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(runQuery, 220);
    });

    el.clearBtn.addEventListener('click', function () {
      // 只清空查询词与属性，保留当前选中的类
      el.queryInput.value = '';
      el.propSel.value = '__ALL__';
      state.focusId = null;
      runQuery();
      el.queryInput.focus();
    });

    el.noticeBack.addEventListener('click', function () {
      state.focusId = null;
      renderChart();
    });

    el.pager.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-page]');
      if (!btn || btn.disabled) return;
      state.page = parseInt(btn.getAttribute('data-page'), 10);
      renderTable();
      el.tableWrap.scrollTop = 0;
    });

    el.tabGraph.addEventListener('click', function () { switchView('graph'); });
    el.tabTable.addEventListener('click', function () { switchView('table'); });

    el.neighborBtn.addEventListener('click', function () {
      state.showNeighbors = !state.showNeighbors;
      el.neighborBtn.classList.toggle('active', state.showNeighbors);
      el.neighborBtn.textContent = state.showNeighbors ? '只看命中节点' : '显示关联节点';
      if (state.view === 'graph') renderChart();
    });

    window.addEventListener('resize', function () {
      if (state.chart) state.chart.resize();
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    cacheEls();
    bindEvents();
    setStatus('等待上传 dump 文件', false);
  });
})();
