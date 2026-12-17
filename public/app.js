/* databaseMCP web arayüzü — şema gezgini + SQL (debug) */
(() => {
  const $ = (id) => document.getElementById(id);
  const connSel = $('connection');
  const statusDot = $('status-dot');
  const statusText = $('status-text');
  const tableList = $('table-list');
  const sideMeta = $('side-meta');
  const searchEl = $('table-search');
  const tabBody = $('tab-body');
  const tabsEl = $('tabs');

  const state = {
    schema: null,
    selected: null,
    detail: null,
    detailCache: new Map(),
    tab: 'columns',
    filter: '',
    sqlResult: null,
  };

  function setStatus(text, kind) {
    statusText.textContent = text;
    statusDot.className = 'dot' + (kind ? ' ' + kind : '');
  }

  function openModal(id) { $(id).classList.add('open'); }
  function closeModal(id) { $(id).classList.remove('open'); }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function fmtNum(n) {
    if (n === null || n === undefined) return '—';
    return Number(n).toLocaleString('tr-TR');
  }

  /* ---------------- bağlantılar ---------------- */

  async function loadConnections() {
    try {
      const res = await fetch('/api/connections');
      const data = await res.json();
      const list = data.connections || [];
      connSel.innerHTML = '';
      if (!list.length) {
        connSel.innerHTML = '<option value="">Bağlantı tanımlı değil</option>';
        setStatus('Bağlantı yok', 'err');
        return;
      }
      for (const c of list) {
        const opt = document.createElement('option');
        opt.value = c.name;
        const env = c.environment ? ` [${c.environment}]` : '';
        opt.textContent = `${c.name}${env} — ${c.type} ${c.host}:${c.port}`;
        connSel.appendChild(opt);
      }
      setStatus('Hazır', 'ok');
      await loadSchema();
    } catch (err) {
      connSel.innerHTML = '<option value="">Bağlantılar yüklenemedi</option>';
      setStatus('Bağlantı listesi alınamadı', 'err');
    }
  }

  /* ---------------- şema ---------------- */

  async function loadSchema(force) {
    const connection = connSel.value;
    if (!connection) return;
    state.schema = null;
    state.selected = null;
    state.detail = null;
    state.detailCache.clear();
    sideMeta.textContent = 'Şema yükleniyor…';
    tableList.innerHTML = '';
    setStatus('Şema yükleniyor…', '');

    try {
      if (force) {
        await fetch('/api/schema/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connection }),
        });
      }
      const res = await fetch(`/api/schema?connection=${encodeURIComponent(connection)}`);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Şema alınamadı');
      state.schema = data;
      renderSidebar();
      const documented = data.tables.filter((t) => t.documented).length;
      sideMeta.textContent =
        `${data.tables.length} tablo · ${documented} tanımlı · ` +
        `${data.relations.length} kesin ilişki · ${data.predictions.length} tahmin`;
      setStatus('Şema hazır', 'ok');
      if (data.tables.length) selectTable(data.tables[0].name);
    } catch (err) {
      sideMeta.textContent = 'Şema alınamadı';
      tableList.innerHTML = '';
      tabBody.innerHTML = '';
      tabBody.appendChild(el('div', 'error-box', err.message || String(err)));
      setStatus('Şema hatası', 'err');
    }
  }

  function renderSidebar() {
    const s = state.schema;
    if (!s) return;
    const q = state.filter.trim().toUpperCase();
    const match = (t) => !q || t.name.toUpperCase().includes(q);
    const documented = s.tables.filter((t) => t.documented && match(t));
    const undocumented = s.tables.filter((t) => !t.documented && match(t));

    tableList.innerHTML = '';
    const addGroup = (title, items) => {
      const h = el('div', 'group-title');
      h.appendChild(document.createTextNode(title + ' '));
      h.appendChild(el('span', 'count', `(${items.length})`));
      tableList.appendChild(h);
      if (!items.length) {
        tableList.appendChild(el('div', 'titem', '—'));
        return;
      }
      for (const t of items) {
        const row = el('div', 'titem' + (state.selected === t.name ? ' active' : ''));
        row.dataset.table = t.name;
        row.appendChild(el('span', 'nm', t.name));
        if (t.type === 'view') row.appendChild(el('span', 'badge view', 'view'));
        row.appendChild(el('span', 'rc', fmtNum(t.rowCount)));
        row.addEventListener('click', () => selectTable(t.name));
        tableList.appendChild(row);
      }
    };
    addGroup('Tanımlı tablolar', documented);
    addGroup('Tanımsız / bağımsız', undocumented);
  }

  async function selectTable(name) {
    state.selected = name;
    for (const n of tableList.querySelectorAll('.titem')) {
      n.classList.toggle('active', n.dataset.table === name);
    }
    if (state.tab === 'sql') return;
    await loadDetail(name);
    renderTab();
  }

  async function loadDetail(name) {
    if (state.detailCache.has(name)) {
      state.detail = state.detailCache.get(name);
      return;
    }
    state.detail = null;
    renderTab();
    const connection = connSel.value;
    try {
      const res = await fetch(
        `/api/table?connection=${encodeURIComponent(connection)}&table=${encodeURIComponent(name)}`,
      );
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Tablo detayı alınamadı');
      state.detailCache.set(name, data);
      if (state.selected === name) {
        state.detail = data;
        renderTab();
      }
    } catch (err) {
      if (state.selected === name) {
        state.detail = { error: err.message || String(err) };
        renderTab();
      }
    }
  }

  /* ---------------- sekmeler ---------------- */

  function setTab(tab) {
    state.tab = tab;
    for (const b of tabsEl.querySelectorAll('.tab')) {
      b.classList.toggle('active', b.dataset.tab === tab);
    }
    renderTab();
  }

  function renderTab() {
    tabBody.innerHTML = '';
    tabBody.classList.toggle('no-pad', state.tab === 'sql');
    if (state.tab === 'sql') {
      renderSql();
      return;
    }
    if (!state.selected) {
      tabBody.appendChild(el('div', 'empty', 'Soldan bir tablo seçin.'));
      return;
    }
    if (!state.detail) {
      tabBody.appendChild(el('div', 'empty', 'Yükleniyor…'));
      return;
    }
    if (state.detail.error) {
      tabBody.appendChild(el('div', 'error-box', state.detail.error));
      return;
    }
    const d = state.detail;
    tabBody.appendChild(headerBlock(d));
    if (state.tab === 'columns') renderColumns(d);
    else if (state.tab === 'indexes') renderIndexes(d);
    else if (state.tab === 'relations') renderRelations(d);
    else if (state.tab === 'sample') renderSample(d);
    else if (state.tab === 'graph') renderGraph(d);
  }

  function headerBlock(d) {
    const wrap = el('div');
    const title = el('div', 'panel-title');
    title.appendChild(el('h2', null, d.table));
    const t = state.schema?.tables.find((x) => x.name === d.table);
    if (t) title.appendChild(el('span', 'sub', t.type === 'view' ? 'view' : 'tablo'));
    wrap.appendChild(title);

    const kv = el('div', 'kv');
    if (d.documented) kv.appendChild(el('span', 'chip ok', 'schema.yaml: tanımlı'));
    else kv.appendChild(el('span', 'chip warn', 'schema.yaml: tanımsız (bağımsız)'));
    if (d.primaryKey) {
      const c = el('span', 'chip');
      c.appendChild(document.createTextNode('PK: '));
      c.appendChild(el('b', null, d.primaryKey));
      kv.appendChild(c);
    }
    if (t && t.rowCount !== null && t.rowCount !== undefined) {
      const c = el('span', 'chip');
      c.appendChild(document.createTextNode('~satır: '));
      c.appendChild(el('b', null, fmtNum(t.rowCount)));
      kv.appendChild(c);
    }
    kv.appendChild(el('span', 'chip', `${d.columns.length} kolon`));
    wrap.appendChild(kv);

    if (d.description) wrap.appendChild(el('div', 'desc', d.description));
    return wrap;
  }

  function dataTable(columns, rows, opts = {}) {
    const wrap = el('div');
    if (!rows || !rows.length) {
      wrap.appendChild(el('div', 'empty', opts.emptyText || 'Kayıt yok.'));
      return wrap;
    }
    const table = el('table');
    const thead = el('thead');
    const trh = el('tr');
    for (const c of columns) trh.appendChild(el('th', null, c.label || c.key));
    thead.appendChild(trh);
    table.appendChild(thead);
    const tbody = el('tbody');
    for (const row of rows) {
      const tr = el('tr');
      for (const c of columns) {
        const v = row[c.key];
        const td = el('td');
        if (v === null || v === undefined) {
          td.textContent = 'NULL';
          td.className = 'null';
        } else if (typeof v === 'object') {
          td.textContent = JSON.stringify(v);
        } else {
          td.textContent = String(v);
        }
        if (c.num) td.classList.add('num');
        td.title = td.textContent;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function renderColumns(d) {
    const rows = d.columns.map((c) => ({
      pos: c.position,
      name: c.name,
      type: c.type,
      nullable: c.nullable ? 'YES' : 'NO',
      identity: c.identity ? 'YES' : '',
      pk: d.primaryKey && c.name.toUpperCase() === String(d.primaryKey).toUpperCase() ? 'PK' : '',
    }));
    tabBody.appendChild(dataTable(
      [
        { key: 'pos', label: '#', num: true },
        { key: 'name', label: 'Kolon' },
        { key: 'type', label: 'Tip' },
        { key: 'nullable', label: 'Nullable' },
        { key: 'identity', label: 'Identity' },
        { key: 'pk', label: 'Anahtar' },
      ],
      rows,
    ));
  }

  function renderIndexes(d) {
    if (!d.indexes.length) {
      tabBody.appendChild(el('div', 'empty', 'İndeks tanımlı değil.'));
      return;
    }
    const rows = d.indexes.map((i) => ({
      name: i.name || '(isimsiz)',
      indid: i.indid,
      keys: i.keyCount,
      unique: i.unique ? 'YES' : '',
      clustered: i.clustered ? 'YES' : '',
      def: i.definition || '',
    }));
    tabBody.appendChild(dataTable(
      [
        { key: 'name', label: 'İndeks' },
        { key: 'indid', label: 'indid', num: true },
        { key: 'keys', label: 'Kolon', num: true },
        { key: 'unique', label: 'Unique' },
        { key: 'clustered', label: 'Clustered' },
        { key: 'def', label: 'Tanım' },
      ],
      rows,
    ));
  }

  function relRow(r, pred) {
    const row = el('div', 'rel' + (pred ? ' pred' : ''));
    row.appendChild(el('span', 'tag ' + (pred ? 'pred' : 'verified'), pred ? 'tahmin' : 'kesin'));
    row.appendChild(el('span', null, r.from));
    row.appendChild(el('span', 'arrow', '→'));
    row.appendChild(el('span', null, r.to));
    if (r.via) row.appendChild(el('span', 'via', `(${r.via})`));
    if (r.note) row.appendChild(el('span', 'note', r.note));
    return row;
  }

  function renderRelations(d) {
    const s = state.schema;
    const name = d.table.toUpperCase();
    const verified = (s?.relations || []).filter(
      (r) => r.from.toUpperCase() === name || r.to.toUpperCase() === name,
    );
    const preds = (s?.predictions || []).filter(
      (r) => r.from.toUpperCase() === name || r.to.toUpperCase() === name,
    );

    tabBody.appendChild(el('div', 'section-label', `Kesin ilişkiler (schema.yaml) — ${verified.length}`));
    if (!verified.length) {
      tabBody.appendChild(el('div', 'empty', 'Bu tablo için tanımlı kesin ilişki yok.'));
    } else {
      const list = el('div', 'rel-list');
      for (const r of verified) list.appendChild(relRow(r, false));
      tabBody.appendChild(list);
    }

    tabBody.appendChild(el('div', 'section-label pred', `Tahminler (doğrulanmadı, işlem yapılmaz) — ${preds.length}`));
    if (!preds.length) {
      tabBody.appendChild(el('div', 'empty', 'Tahmin yok.'));
    } else {
      const list = el('div', 'rel-list');
      for (const r of preds) list.appendChild(relRow(r, true));
      tabBody.appendChild(list);
    }
  }

  function renderSample(d) {
    if (d.sample?.error) {
      tabBody.appendChild(el('div', 'error-box', d.sample.error));
      return;
    }
    const cols = (d.sample?.columns || []).map((c) => ({ key: c, label: c }));
    tabBody.appendChild(dataTable(cols, d.sample?.rows || [], { emptyText: 'Tabloda kayıt yok.' }));
  }

  /* ---------------- grafik ---------------- */

  function renderGraph(d) {
    const s = state.schema;
    const name = d.table.toUpperCase();
    const verified = (s?.relations || []).filter(
      (r) => r.from.toUpperCase() === name || r.to.toUpperCase() === name,
    );
    const preds = (s?.predictions || []).filter(
      (r) => r.from.toUpperCase() === name || r.to.toUpperCase() === name,
    );

    const wrap = el('div', 'graph-wrap');
    const legend = el('div', 'graph-legend');
    const l1 = el('span');
    l1.appendChild(el('span', 'line'));
    l1.appendChild(document.createTextNode('kesin ilişki'));
    const l2 = el('span');
    l2.appendChild(el('span', 'line pred'));
    l2.appendChild(document.createTextNode('tahmin (tıklanamaz)'));
    legend.appendChild(l1);
    legend.appendChild(l2);
    wrap.appendChild(legend);

    const W = 1000, H = 560, cx = W / 2, cy = H / 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'graph');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const neighbors = [];
    const seen = new Set();
    for (const r of verified) {
      const other = r.from.toUpperCase() === name ? r.to : r.from;
      if (other.toUpperCase() === name || seen.has(other.toUpperCase())) continue;
      seen.add(other.toUpperCase());
      neighbors.push({ name: other, via: r.via, pred: false });
    }
    for (const r of preds) {
      const other = r.from.toUpperCase() === name ? r.to : r.from;
      if (other.toUpperCase() === name || seen.has(other.toUpperCase())) continue;
      seen.add(other.toUpperCase());
      neighbors.push({ name: other, via: r.via, pred: true });
    }

    const R = Math.min(W, H) / 2 - 90;
    const positions = new Map();
    positions.set(name, { x: cx, y: cy });
    neighbors.forEach((n, i) => {
      const a = (2 * Math.PI * i) / Math.max(neighbors.length, 1) - Math.PI / 2;
      positions.set(n.name.toUpperCase(), { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) });
    });

    const drawEdge = (from, to, pred, label) => {
      const p1 = positions.get(from.toUpperCase());
      const p2 = positions.get(to.toUpperCase());
      if (!p1 || !p2) return;
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', p1.x); line.setAttribute('y1', p1.y);
      line.setAttribute('x2', p2.x); line.setAttribute('y2', p2.y);
      line.setAttribute('class', 'edge' + (pred ? ' pred' : ''));
      svg.appendChild(line);
      if (label) {
        const t = document.createElementNS(ns, 'text');
        t.setAttribute('x', (p1.x + p2.x) / 2);
        t.setAttribute('y', (p1.y + p2.y) / 2 - 4);
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('class', 'edge-label');
        t.textContent = label;
        svg.appendChild(t);
      }
    };

    for (const r of verified) drawEdge(r.from, r.to, false, r.via);
    for (const r of preds) drawEdge(r.from, r.to, true, r.via);

    const drawNode = (label, x, y, center, pred) => {
      const g = document.createElementNS(ns, 'g');
      g.setAttribute('class', 'node' + (center ? ' center' : '') + (pred ? ' pred' : ''));
      const w = Math.max(90, label.length * 7 + 20);
      const rect = document.createElementNS(ns, 'rect');
      rect.setAttribute('x', x - w / 2); rect.setAttribute('y', y - 14);
      rect.setAttribute('width', w); rect.setAttribute('height', 28);
      rect.setAttribute('rx', 7);
      g.appendChild(rect);
      const t = document.createElementNS(ns, 'text');
      t.setAttribute('x', x); t.setAttribute('y', y + 4);
      t.setAttribute('text-anchor', 'middle');
      t.textContent = label;
      g.appendChild(t);
      if (!center && !pred) {
        g.style.cursor = 'pointer';
        g.addEventListener('click', () => selectTable(label));
      }
      svg.appendChild(g);
    };

    drawNode(name, cx, cy, true, false);
    for (const n of neighbors) {
      const p = positions.get(n.name.toUpperCase());
      drawNode(n.name, p.x, p.y, false, n.pred);
    }

    wrap.appendChild(svg);
    if (!neighbors.length) {
      wrap.appendChild(el('div', 'hint', 'Bu tablo için ilişki/tahmin yok.'));
    }
    tabBody.appendChild(wrap);
  }

  /* ---------------- SQL (debug) ---------------- */

  function renderSql() {
    const wrap = el('div', 'sql-wrap');
    const toolbar = el('div', 'sql-toolbar');
    const runBtn = el('button', 'primary', 'Çalıştır');
    const meta = el('span', 'hint', 'Ctrl+Enter ile çalıştır');
    toolbar.appendChild(runBtn);
    toolbar.appendChild(meta);
    wrap.appendChild(toolbar);

    const ta = el('textarea');
    ta.id = 'query';
    ta.spellcheck = false;
    ta.placeholder = 'SELECT ...';
    ta.value = state.sqlText || 'SELECT 1 AS test';
    ta.addEventListener('input', () => { state.sqlText = ta.value; });
    wrap.appendChild(ta);

    const results = el('div', 'results');
    const head = el('div', 'results-head');
    const metaEl = el('span', null, state.sqlResult ? state.sqlResult.meta : 'Henüz sorgu çalıştırılmadı.');
    head.appendChild(metaEl);
    head.appendChild(el('span', 'spacer'));
    results.appendChild(head);
    const tw = el('div', 'table-wrap');
    results.appendChild(tw);
    wrap.appendChild(results);

    const paint = () => {
      tw.innerHTML = '';
      const r = state.sqlResult;
      if (!r) { tw.appendChild(el('div', 'empty', 'Sonuçlar burada görünecek.')); return; }
      if (r.error) { tw.appendChild(el('div', 'error-box', r.error)); return; }
      const cols = (r.columns && r.columns.length ? r.columns : Object.keys(r.rows[0] || {})).map((c) => ({ key: c, label: c }));
      tw.appendChild(dataTable(cols, r.rows, { emptyText: 'Sonuç kümesi boş.' }));
    };
    paint();

    const run = async () => {
      const connection = connSel.value;
      const query = ta.value;
      if (!connection) { setStatus('Önce bir bağlantı seçin', 'err'); return; }
      if (!query.trim()) { setStatus('Sorgu boş', 'err'); return; }
      runBtn.disabled = true;
      setStatus('Çalışıyor…', '');
      metaEl.textContent = 'Sorgu çalıştırılıyor…';
      try {
        const res = await fetch('/api/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connection, query }),
        });
        const data = await res.json();
        if (!res.ok || data.success === false) {
          state.sqlResult = { error: data.error || JSON.stringify(data) };
          metaEl.textContent = 'Hata';
          setStatus('Hata', 'err');
        } else {
          state.sqlResult = {
            rows: data.rows,
            columns: data.columns,
            meta: `${data.rowCount} satır · ${data.durationMs} ms · ${data.connection} (${data.type})`,
          };
          metaEl.textContent = state.sqlResult.meta;
          setStatus('Tamamlandı', 'ok');
        }
      } catch (err) {
        state.sqlResult = { error: err.message || String(err) };
        metaEl.textContent = 'Hata';
        setStatus('Bağlantı hatası', 'err');
      } finally {
        runBtn.disabled = false;
        paint();
      }
    };

    runBtn.addEventListener('click', run);
    ta.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
    });

    tabBody.appendChild(wrap);
  }

  /* ---------------- modallar ---------------- */

  async function showDebug() {
    openModal('debug-modal');
    const pre = $('debug-content');
    pre.textContent = 'Yükleniyor…';
    try {
      const res = await fetch('/api/debug/last');
      pre.textContent = JSON.stringify(await res.json(), null, 2);
    } catch (err) {
      pre.textContent = 'Debug kaydı alınamadı: ' + (err.message || err);
    }
  }

  async function showAbout() {
    openModal('about-modal');
    try {
      const res = await fetch('/api/about');
      const data = await res.json();
      $('about-name').textContent = data.name || 'databaseMCP';
      $('about-version').textContent = data.version || '—';
      $('about-desc').textContent = data.description || '—';
      $('about-license').textContent = data.license || '—';
      $('about-node').textContent = data.node || '—';
      if (data.github) {
        const a = $('about-github');
        a.href = data.github;
        a.lastChild.textContent = ' ' + data.github.replace(/^https?:\/\//, '');
      }
    } catch { /* statik bilgiler kalır */ }
  }

  /* ---------------- olaylar ---------------- */

  connSel.addEventListener('change', () => loadSchema(false));
  $('btn-refresh').addEventListener('click', () => loadSchema(true));
  searchEl.addEventListener('input', () => {
    state.filter = searchEl.value;
    renderSidebar();
  });
  tabsEl.addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (b) setTab(b.dataset.tab);
  });

  $('btn-debug').addEventListener('click', showDebug);
  $('btn-debug-close').addEventListener('click', () => closeModal('debug-modal'));
  $('btn-debug-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('debug-content').textContent);
      $('btn-debug-copy').textContent = 'Kopyalandı';
      setTimeout(() => ($('btn-debug-copy').textContent = 'Kopyala'), 1200);
    } catch { /* yoksay */ }
  });
  $('btn-about').addEventListener('click', showAbout);
  $('btn-about-close').addEventListener('click', () => closeModal('about-modal'));

  for (const id of ['debug-modal', 'about-modal']) {
    $(id).addEventListener('click', (e) => { if (e.target === $(id)) closeModal(id); });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeModal('debug-modal'); closeModal('about-modal'); }
  });

  loadConnections();
})();
