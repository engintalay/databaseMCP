/* databaseMCP web arayüzü — şema gezgini + SQL (debug) */
(() => {
  const $ = (id) => document.getElementById(id);
  const connSel = $('connection');
  const dbSel = $('database');
  const dbChip = $('db-chip');
  const statusDot = $('status-dot');
  const statusText = $('status-text');
  const tableList = $('table-list');
  const sideMeta = $('side-meta');
  const searchEl = $('table-search');
  const rowCountsEl = $('show-row-counts');
  const tabBody = $('tab-body');
  const tabsEl = $('tabs');

  const state = {
    schema: null,
    selected: null,
    detail: null,
    detailCache: new Map(),
    tab: 'columns',
    filter: '',
    showRowCounts: false,
    sqlResult: null,
    database: null,
    databases: null,
    connections: [],
    editing: null,
    editingRelation: null,
    scanQuery: '',
    scanResult: null,
    genTable: null,
    genSql: null,
    genTables: [],
    genCriteria: {},
    genDetails: {},
    genManual: [],
    genResult: null,
    genFilter: '',
    genJoinType: 'left',
    genJoinTypes: {},
    trace: {
      entries: [],
      auto: false,
      timer: null,
      kind: 'all',
      errorsOnly: false,
      q: '',
      debugEnabled: false,
      max: 500,
      total: 0,
    },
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

  async function loadConnections(preferred) {
    try {
      const res = await fetch('/api/connections');
      const data = await res.json();
      const list = data.connections || [];
      state.connections = list;
      const prev = preferred || connSel.value;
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
      if (prev && list.some((c) => c.name === prev)) connSel.value = prev;
      setStatus('Hazır', 'ok');
      await loadDatabases();
    } catch (err) {
      connSel.innerHTML = '<option value="">Bağlantılar yüklenemedi</option>';
      setStatus('Bağlantı listesi alınamadı', 'err');
    }
  }

  /* ---------------- erişim yönetimi ---------------- */

  function connFormStatus(text, kind) {
    const s = $('cf-status');
    s.textContent = text || '';
    s.className = 'form-status' + (kind ? ' ' + kind : '');
  }

  async function openConnections() {
    openModal('connections-modal');
    hideConnForm();
    await refreshConnList();
  }

  async function refreshConnList() {
    try {
      const res = await fetch('/api/connections');
      const data = await res.json();
      state.connections = data.connections || [];
      renderConnections();
    } catch (err) {
      $('conn-tbody').innerHTML = '';
      $('conn-empty').style.display = '';
      $('conn-empty').textContent = 'Bağlantı listesi alınamadı: ' + (err.message || err);
    }
  }

  function renderConnections() {
    const tbody = $('conn-tbody');
    tbody.innerHTML = '';
    const list = state.connections;
    $('conn-empty').style.display = list.length ? 'none' : '';
    for (const c of list) {
      const tr = document.createElement('tr');
      const td = (text, cls) => {
        const n = el('td', cls, text);
        tr.appendChild(n);
        return n;
      };
      td(c.name, 'name');
      const envTd = document.createElement('td');
      envTd.appendChild(el('span', 'env-badge ' + (c.environment || ''), c.environment || '—'));
      tr.appendChild(envTd);
      td(c.type || '—');
      td(`${c.host || '—'}:${c.port || '—'}`);
      td(c.database || '—');
      td(c.username || '—');
      td(c.charset || '—');
      td(c.hasPassword ? '••••' : 'yok');

      const act = document.createElement('td');
      const wrap = el('div', 'conn-actions');
      const edit = el('button', '', 'Düzenle');
      edit.addEventListener('click', () => showConnForm(c.name));
      const test = el('button', '', 'Test');
      test.addEventListener('click', () => testSaved(c.name, test));
      const del = el('button', 'danger', 'Sil');
      del.addEventListener('click', () => removeConnection(c.name));
      wrap.append(edit, test, del);
      act.appendChild(wrap);
      tr.appendChild(act);
      tbody.appendChild(tr);
    }
  }

  function showConnForm(name) {
    const c = name ? state.connections.find((x) => x.name === name) : null;
    state.editing = name || null;
    $('conn-list-wrap').style.display = 'none';
    $('conn-form').style.display = '';
    $('cf-name').value = c ? c.name : '';
    $('cf-env').value = c?.environment || 'test';
    $('cf-type').value = c?.type || 'sybase';
    $('cf-host').value = c?.host || '';
    $('cf-port').value = c?.port || (c?.type === 'pg' ? 5432 : 4300);
    $('cf-dbname').value = c?.database || '';
    $('cf-username').value = c?.username || '';
    $('cf-charset').value = c?.charset || (c?.type === 'pg' ? 'UTF-8' : 'cp1254');
    $('cf-password').value = '';
    $('cf-password').placeholder = c?.hasPassword
      ? 'Değiştirmek için girin (kayıtlı)'
      : 'Şifre';
    connFormStatus(c ? `"${c.name}" düzenleniyor` : 'Yeni erişim', '');
    $('cf-name').focus();
  }

  function hideConnForm() {
    state.editing = null;
    $('conn-form').style.display = 'none';
    $('conn-list-wrap').style.display = '';
    connFormStatus('', '');
  }

  function readConnForm() {
    return {
      name: $('cf-name').value.trim(),
      originalName: state.editing || undefined,
      environment: $('cf-env').value,
      type: $('cf-type').value,
      host: $('cf-host').value.trim(),
      port: Number($('cf-port').value),
      dbname: $('cf-dbname').value.trim(),
      username: $('cf-username').value.trim(),
      charset: $('cf-charset').value.trim(),
      password: $('cf-password').value,
    };
  }

  async function saveConnForm(e) {
    e.preventDefault();
    const body = readConnForm();
    const btn = $('cf-save');
    btn.disabled = true;
    connFormStatus('Kaydediliyor…', 'busy');
    try {
      const res = await fetch('/api/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Kaydedilemedi');
      hideConnForm();
      await refreshConnList();
      await loadConnections(data.connection?.name);
      setStatus('Erişim kaydedildi', 'ok');
    } catch (err) {
      connFormStatus(err.message || String(err), 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function testConnForm() {
    const body = readConnForm();
    const btn = $('cf-test');
    btn.disabled = true;
    connFormStatus('Test ediliyor…', 'busy');
    try {
      const res = await fetch('/api/connections/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Bağlantı başarısız');
      const server = data.server
        ? ` · ${String(data.server).split('\n')[0].slice(0, 80)}`
        : '';
      connFormStatus(`Bağlantı başarılı (${data.durationMs} ms)${server}`, 'ok');
    } catch (err) {
      connFormStatus('Bağlantı hatası: ' + (err.message || String(err)), 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function testSaved(name, btn) {
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '…';
    try {
      const res = await fetch('/api/connections/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Bağlantı başarısız');
      btn.textContent = 'OK';
      setStatus(`"${name}" bağlantısı başarılı (${data.durationMs} ms)`, 'ok');
    } catch (err) {
      btn.textContent = 'Hata';
      setStatus(`"${name}" test hatası: ${err.message || err}`, 'err');
    } finally {
      setTimeout(() => {
        btn.textContent = old;
        btn.disabled = false;
      }, 1500);
    }
  }

  async function removeConnection(name) {
    if (!confirm(`"${name}" erişimi silinsin mi?`)) return;
    try {
      const res = await fetch(`/api/connections/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Silinemedi');
      await refreshConnList();
      await loadConnections();
      setStatus(`"${name}" silindi`, 'ok');
    } catch (err) {
      setStatus('Silme hatası: ' + (err.message || String(err)), 'err');
    }
  }

  /* ---------------- veritabanları ---------------- */

  function dbStorageKey(connection) {
    return `dbmcp.db.${connection}`;
  }

  function setDbChip(name, kind, title) {
    dbChip.textContent = name ? `VT: ${name}` : 'VT: —';
    dbChip.className = 'db-chip' + (kind ? ' ' + kind : '');
    dbChip.title = title || 'Sorguların çalıştığı veritabanı';
  }

  async function loadDatabases() {
    const connection = connSel.value;
    if (!connection) return;
    dbSel.innerHTML = '<option value="">VT yükleniyor…</option>';
    dbSel.disabled = true;
    setDbChip(null, null, 'Veritabanı listesi yükleniyor…');
    try {
      const res = await fetch(`/api/databases?connection=${encodeURIComponent(connection)}`);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Veritabanı listesi alınamadı');
      state.databases = data;

      const list = data.databases || [];
      dbSel.innerHTML = '';
      for (const d of list) {
        const opt = document.createElement('option');
        opt.value = d.name;
        opt.textContent = d.system ? `${d.name} (sistem)` : d.name;
        dbSel.appendChild(opt);
      }

      // Seçim sırası: kayıtlı tercih -> config dbname -> sunucunun gerçek VT'si -> ilk kullanıcı VT'si
      const saved = localStorage.getItem(dbStorageKey(connection));
      const names = new Set(list.map((d) => d.name));
      let chosen = null;
      if (saved && names.has(saved)) chosen = saved;
      else if (data.configured && names.has(data.configured)) chosen = data.configured;
      else if (data.current && names.has(data.current)) chosen = data.current;
      else chosen = (list.find((d) => !d.system) || list[0] || {}).name || null;

      if (chosen) dbSel.value = chosen;
      dbSel.disabled = false;

      if (data.configured && data.configuredExists === false) {
        setDbChip(
          chosen,
          'warn',
          `Config'deki veritabanı "${data.configured}" bu sunucuda yok. ` +
            `Gerçek VT: ${data.current || 'bilinmiyor'}. Seçili: ${chosen}`,
        );
      } else {
        setDbChip(chosen, null, `Sorgular "${chosen}" veritabanında çalışır.`);
      }

      state.database = chosen;
      await loadSchema();
    } catch (err) {
      dbSel.innerHTML = '<option value="">VT listesi alınamadı</option>';
      dbSel.disabled = false;
      setDbChip(null, 'err', err.message || String(err));
      setStatus('Veritabanı listesi alınamadı', 'err');
      await loadSchema();
    }
  }

  /* ---------------- şema ---------------- */

  async function loadSchema(force) {
    const connection = connSel.value;
    if (!connection) return;
    const database = dbSel.value || state.database || null;
    const prevSelected = state.selected;
    state.database = database;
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
          body: JSON.stringify({ connection, database }),
        });
      }
      const qs = new URLSearchParams({ connection });
      if (database) qs.set('database', database);
      // Satır sayıları yalnızca kullanıcı işaretlemişse istenir.
      if (state.showRowCounts) qs.set('rowCounts', '1');
      const res = await fetch(`/api/schema?${qs}`);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Şema alınamadı');
      state.schema = data;
      renderSidebar();
      const documented = data.tables.filter((t) => t.documented).length;
      const missing = (data.missingDocumented || []).length;
      sideMeta.textContent =
        `${data.database || '—'} · ${data.tables.length} tablo · ${documented} tanımlı · ` +
        `${data.relations.length} kesin ilişki · ${data.predictions.length} tahmin` +
        (missing ? ` · schema.yaml'daki ${missing} tablo bu VT'de yok` : '');
      if (missing) sideMeta.classList.add('warn-text');
      else sideMeta.classList.remove('warn-text');
      setStatus('Şema hazır', 'ok');
      if (data.tables.length) {
        const keep = data.tables.some((t) => t.name === prevSelected) ? prevSelected : data.tables[0].name;
        selectTable(keep);
      }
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
        if (state.showRowCounts) row.appendChild(el('span', 'rc', fmtNum(t.rowCount)));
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
    if (state.tab === 'gen') { renderTab(); return; }
    if (state.tab === 'sql' || state.tab === 'scan') return;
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
    const database = state.database || dbSel.value || null;
    try {
      const qs = new URLSearchParams({ connection, table: name });
      if (database) qs.set('database', database);
      const res = await fetch(`/api/table?${qs}`);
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
    if (state.tab === 'trace' && tab !== 'trace') stopTraceAuto();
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
    if (state.tab === 'trace') {
      renderTracePage();
      return;
    }
    if (state.tab === 'scan') {
      renderScanPage();
      return;
    }
    if (state.tab === 'gen') {
      renderGenPage();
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
    if (d.database) {
      const c = el('span', 'chip');
      c.appendChild(document.createTextNode('VT: '));
      c.appendChild(el('b', null, d.database));
      kv.appendChild(c);
    }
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
      if (t.rowCountSource) c.title = t.rowCountSource;
      c.appendChild(document.createTextNode('~satır: '));
      c.appendChild(el('b', null, fmtNum(t.rowCount)));
      kv.appendChild(c);
    } else if (t && t.type !== 'view') {
      // Satır sayısı yalnızca istenirse alınır (Sybase: sp_spaceused, PG: reltuples).
      const btn = el('button', 'chip', 'Satır sayısını getir');
      btn.type = 'button';
      btn.title = 'Yaklaşık satır sayısını katalog istatistiğinden al (COUNT(*) taraması yapılmaz)';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Alınıyor…';
        try {
          const qs = new URLSearchParams({ connection: connSel.value, table: d.table });
          const database = state.database || dbSel.value || null;
          if (database) qs.set('database', database);
          const res = await fetch(`/api/table-row-count?${qs}`);
          const data = await res.json();
          if (!res.ok || data.error) throw new Error(data.error || 'Satır sayısı alınamadı');
          t.rowCount = data.rowCount;
          t.rowCountSource = data.rowCountSource;
          renderSidebar();
          renderTab();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Satır sayısını getir';
          setStatus('Satır sayısı alınamadı: ' + (err.message || String(err)), 'err');
        }
      });
      kv.appendChild(btn);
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
    // Kolonun hangi indekslerde yer aldığını indeks tanımlarından türet.
    const idxByCol = new Map();
    for (const ix of d.indexes || []) {
      for (const col of ix.columns || []) {
        const key = String(col).toUpperCase();
        if (!idxByCol.has(key)) idxByCol.set(key, []);
        idxByCol.get(key).push(ix.name);
      }
    }
    const rows = d.columns.map((c) => ({
      pos: c.position,
      name: c.name,
      type: c.type,
      nullable: c.nullable ? 'YES' : 'NO',
      identity: c.identity ? 'YES' : '',
      pk: d.primaryKey && c.name.toUpperCase() === String(d.primaryKey).toUpperCase() ? 'PK' : '',
      idx: (idxByCol.get(c.name.toUpperCase()) || []).join(', '),
      desc: c.description || '',
    }));
    const cols = [
      { key: 'pos', label: '#', num: true },
      { key: 'name', label: 'Kolon' },
      { key: 'type', label: 'Tip' },
      { key: 'nullable', label: 'Nullable' },
      { key: 'identity', label: 'Identity' },
      { key: 'pk', label: 'Anahtar' },
      { key: 'idx', label: 'İndeks' },
    ];
    if (rows.some((r) => r.desc)) cols.push({ key: 'desc', label: 'Açıklama' });
    tabBody.appendChild(dataTable(cols, rows));
  }

  function renderIndexes(d) {
    if (!d.indexes.length) {
      tabBody.appendChild(el('div', 'empty', 'İndeks tanımlı değil.'));
      return;
    }
    const rows = d.indexes.map((i) => ({
      name: i.name || '(isimsiz)',
      indid: i.indid ?? '',
      columns: (i.columns && i.columns.length)
        ? i.columns.join(', ')
        : (i.keyCount ?? ''),
      unique: i.unique ? 'YES' : '',
      clustered: i.clustered ? 'YES' : '',
      primary: i.primary ? 'YES' : '',
    }));
    tabBody.appendChild(dataTable(
      [
        { key: 'name', label: 'İndeks' },
        { key: 'indid', label: 'indid', num: true },
        { key: 'columns', label: 'Kolonlar' },
        { key: 'unique', label: 'Unique' },
        { key: 'clustered', label: 'Clustered' },
        { key: 'primary', label: 'PK' },
      ],
      rows,
    ));
  }

  function relRow(r, pred, opts = {}) {
    const row = el('div', 'rel' + (pred ? ' pred' : ''));
    row.appendChild(el('span', 'tag ' + (pred ? 'pred' : 'verified'), pred ? 'tahmin' : 'kesin'));
    row.appendChild(el('span', null, r.from));
    row.appendChild(el('span', 'arrow', '→'));
    row.appendChild(el('span', null, r.to));
    const pairs = Array.isArray(r.pairs) && r.pairs.length
      ? r.pairs
      : (r.via ? [{ from: r.via, to: r.toVia || r.via }] : []);
    if (pairs.length) {
      const label = pairs
        .map((p) => (p.to && p.to.toUpperCase() !== String(p.from).toUpperCase()
          ? `${p.from} → ${p.to}`
          : p.from))
        .join(', ');
      row.appendChild(el('span', 'via', `(${label})`));
    }
    if (r.source) row.appendChild(el('span', 'src', r.source));
    if (r.targetMissing) {
      const b = el('span', 'tag missing', 'hedef yok');
      b.title = 'Hedef tablo bu veritabanında yok; ilişki schema.yaml\'dan geliyor.';
      row.appendChild(b);
    }
    if (opts.onPromote) {
      const b = el('button', 'mini', 'Kesinleştir');
      b.title = 'Bu ilişkiyi doğrulanmış (kesin) olarak schema.yaml\'a yaz';
      b.addEventListener('click', () => opts.onPromote(r));
      row.appendChild(b);
    }
    if (opts.onEdit) {
      const b = el('button', 'mini', 'Düzenle');
      b.addEventListener('click', () => opts.onEdit(r));
      row.appendChild(b);
    }
    if (opts.onDelete) {
      const b = el('button', 'mini', 'Sil');
      b.addEventListener('click', () => opts.onDelete(r));
      row.appendChild(b);
    }
    if (r.note) row.appendChild(el('span', 'note', r.note));
    return row;
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function reloadSchemaKeepSelection() {
    const sel = state.selected;
    try {
      await postJson('/api/schema/refresh', {
        connection: connSel.value,
        database: state.database || dbSel.value || null,
      });
    } catch {
      /* önbellek zaten tazelenmiş olabilir */
    }
    await loadSchema(false);
    if (sel) await selectTable(sel);
  }

  async function promoteRelation(r) {
    try {
      const pairs = Array.isArray(r.pairs) && r.pairs.length
        ? r.pairs
        : [{ from: r.via, to: r.toVia || r.via }];
      await postJson('/api/relations', {
        connection: connSel.value,
        database: state.database || dbSel.value || null,
        from: r.from,
        to: r.to,
        pairs,
        confidence: 'high',
        source: 'verified',
        note: r.note || null,
      });
      await reloadSchemaKeepSelection();
    } catch (err) {
      setStatus('İlişki güncellenemedi: ' + (err.message || err), 'err');
    }
  }

  async function deleteRelation(r) {
    if (!confirm(`${r.from} → ${r.to} ilişkisi silinsin mi?`)) return;
    try {
      await postJson('/api/relations/delete', {
        connection: connSel.value,
        database: state.database || dbSel.value || null,
        from: r.from,
        to: r.to,
        pairs: r.pairs || [{ from: r.via, to: r.toVia || r.via }],
      });
      await reloadSchemaKeepSelection();
    } catch (err) {
      setStatus('İlişki silinemedi: ' + (err.message || err), 'err');
    }
  }

  function relationForm(d, opts = {}) {
    const wrap = el('div', 'rel-form');
    const row1 = el('div', 'row');

    const original = opts.original || null;
    const from = el('input');
    from.value = (original?.from) || d.table;
    from.placeholder = 'Kaynak tablo';
    from.setAttribute('aria-label', 'Kaynak tablo');

    const to = el('input');
    to.placeholder = 'Hedef tablo';
    to.setAttribute('list', 'rel-to-list');
    to.setAttribute('aria-label', 'Hedef tablo');
    to.value = original?.to || '';
    const list = el('datalist');
    list.id = 'rel-to-list';
    for (const t of (state.schema?.tables || [])) {
      const o = document.createElement('option');
      o.value = t.name;
      list.appendChild(o);
    }

    row1.appendChild(from);
    row1.appendChild(to);
    row1.appendChild(list);

    // Kolon çiftleri: her satır bir kaynak→hedef kolon eşleşmesi.
    const pairsWrap = el('div', 'rel-pairs');
    let targetColumns = [];

    function fillSourceOptions(sel) {
      const keep = sel.value;
      sel.innerHTML = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = 'Kaynak kolon…';
      sel.appendChild(empty);
      for (const c of (d.columns || [])) {
        const o = document.createElement('option');
        o.value = c.name;
        o.textContent = c.name;
        sel.appendChild(o);
      }
      if (keep) sel.value = keep;
    }

    function fillTargetOptions(sel) {
      const keep = sel.value;
      sel.innerHTML = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = targetColumns.length ? 'Hedef kolon…' : '(hedef tablo seçin)';
      sel.appendChild(empty);
      for (const c of targetColumns) {
        const o = document.createElement('option');
        o.value = c.name;
        o.textContent = c.name;
        sel.appendChild(o);
      }
      sel.disabled = !targetColumns.length;
      if (keep) sel.value = keep;
    }

    function makePairRow() {
      const row = el('div', 'rel-pair');
      const via = el('select');
      via.className = 'rel-via';
      via.setAttribute('aria-label', 'Kaynak kolon');
      fillSourceOptions(via);

      const toVia = el('select');
      toVia.className = 'rel-tovia';
      toVia.setAttribute('aria-label', 'Hedef kolon');
      fillTargetOptions(toVia);

      // Kaynak kolonla aynı adlı hedef kolon varsa otomatik seç.
      via.addEventListener('change', () => {
        if (!via.value) return;
        const same = targetColumns.find(
          (c) => c.name.toUpperCase() === via.value.toUpperCase(),
        );
        if (same) toVia.value = same.name;
      });

      const del = el('button', 'mini', '×');
      del.title = 'Bu kolon çiftini kaldır';
      del.addEventListener('click', () => {
        if (pairsWrap.children.length > 1) row.remove();
      });

      row.appendChild(via);
      row.appendChild(el('span', 'arrow', '→'));
      row.appendChild(toVia);
      row.appendChild(del);
      return row;
    }

    async function loadTargetColumns() {
      const name = to.value.trim();
      targetColumns = [];
      if (name) {
        try {
          const qs = new URLSearchParams({ connection: connSel.value, table: name });
          const database = state.database || dbSel.value || null;
          if (database) qs.set('database', database);
          const res = await fetch(`/api/table?${qs}`);
          const data = await res.json();
          if (!res.ok || data.error) throw new Error(data.error || 'Kolonlar alınamadı');
          targetColumns = data.columns || [];
        } catch {
          targetColumns = [];
        }
      }
      for (const row of pairsWrap.querySelectorAll('.rel-pair')) {
        const sel = row.querySelector('.rel-tovia');
        const preset = row._presetTo || sel.value;
        fillTargetOptions(sel);
        if (preset) sel.value = preset;
        row._presetTo = null;
      }
    }

    to.addEventListener('change', loadTargetColumns);

    const initPairs = (original?.pairs && original.pairs.length)
      ? original.pairs
      : (original?.via ? [{ from: original.via, to: original.toVia || original.via }] : [null]);

    for (const p of initPairs) {
      const row = makePairRow();
      if (p) {
        row.querySelector('.rel-via').value = p.from;
        // hedef kolon hedef tablo yüklenince dolacak
        row._presetTo = p.to;
      }
      pairsWrap.appendChild(row);
    }

    const addPair = el('button', 'mini', '+ Kolon çifti ekle');
    addPair.addEventListener('click', () => pairsWrap.appendChild(makePairRow()));

    const row2 = el('div', 'row');
    const conf = el('select');
    conf.setAttribute('aria-label', 'confidence');
    for (const v of ['high', 'medium', 'low']) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = `confidence: ${v}`;
      conf.appendChild(o);
    }
    const src = el('select');
    src.setAttribute('aria-label', 'source');
    for (const v of ['verified', 'tentative', 'detected']) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = `source: ${v}`;
      src.appendChild(o);
    }
    const note = el('input');
    note.placeholder = 'Not (isteğe bağlı)';
    note.setAttribute('aria-label', 'Not');
    const btn = el('button', 'primary', 'Kaydet');
    const status = el('span', 'form-status');
    row2.appendChild(conf);
    row2.appendChild(src);
    row2.appendChild(note);
    row2.appendChild(btn);
    row2.appendChild(status);

    const hint = el('div', 'hint',
      'Her satır bir kaynak→hedef kolon çiftidir. "+ Kolon çifti ekle" ile ' +
      'bileşik (çoklu kolon) ilişki tanımlanabilir; aynı iki tablo arasında ' +
      'farklı kolon çiftleriyle birden fazla ilişki de kurulabilir. Kesin ' +
      'sayılması için source=verified + confidence=high gerekir. Diğerleri ' +
      'tahmin olarak gösterilir; hiçbir işlem onlara dayanmaz.');

    if (original) {
      conf.value = original.confidence || 'high';
      src.value = original.source || 'verified';
      note.value = original.note || '';
      // Düzenleme modunda iptal.
      const cancel = el('button', 'mini', 'İptal');
      cancel.addEventListener('click', () => {
        state.editingRelation = null;
        renderTab();
      });
      row2.insertBefore(cancel, btn);
    }

    btn.addEventListener('click', async () => {
      btn.disabled = true;
      status.className = 'form-status busy';
      status.textContent = 'Kaydediliyor…';
      try {
        const pairs = [...pairsWrap.querySelectorAll('.rel-pair')]
          .map((row) => ({
            from: row.querySelector('.rel-via').value.trim(),
            to: row.querySelector('.rel-tovia').value.trim(),
          }))
          .filter((p) => p.from);
        if (!pairs.length) throw new Error('En az bir kaynak kolon seçin.');
        const payload = {
          connection: connSel.value,
          database: state.database || dbSel.value || null,
          from: from.value.trim(),
          to: to.value.trim(),
          pairs,
          confidence: conf.value,
          source: src.value,
          note: note.value.trim() || null,
        };
        if (original) {
          await postJson('/api/relations/update', {
            connection: connSel.value,
            database: state.database || dbSel.value || null,
            original,
            relation: payload,
          });
          state.editingRelation = null;
        } else {
          await postJson('/api/relations', payload);
        }
        await reloadSchemaKeepSelection();
      } catch (err) {
        status.className = 'form-status err';
        status.textContent = err.message || String(err);
        btn.disabled = false;
      }
    });

    // hedef tablo önceden doluysa kolonları yükle
    if (to.value.trim()) loadTargetColumns();

    wrap.appendChild(row1);
    wrap.appendChild(pairsWrap);
    wrap.appendChild(addPair);
    wrap.appendChild(row2);
    wrap.appendChild(hint);
    return wrap;
  }

  /* -------- tespit edilen ilişki taslağı (düzenle + tek tek ekle) -------- */

  function relationPairsOf(r) {
    return (r.pairs && r.pairs.length)
      ? r.pairs
      : [{ from: r.via || '', to: r.toVia || r.via || '' }];
  }

  /** İlişki schema.relations içinde zaten var mı? */
  function relationIsKnown(r) {
    return (state.schema?.relations || []).some((x) => {
      const xp = x.pairs || (x.via ? [{ from: x.via, to: x.toVia || x.via }] : []);
      if (x.from.toUpperCase() !== String(r.from || '').toUpperCase()) return false;
      if (x.to.toUpperCase() !== String(r.to || '').toUpperCase()) return false;
      const a = xp.map((p) => `${p.from}>${p.to}`.toUpperCase()).join('&');
      const b = relationPairsOf(r).map((p) => `${p.from}>${p.to}`.toUpperCase()).join('&');
      return a === b;
    });
  }

  /**
   * Tespit edilen ilişki için düzenlenebilir taslak kartı.
   * "Ekle" yalnızca bu ilişkiyi kaydeder; "Atla" taslağı kapatır.
   * opts: { confidence, source (değer ya da () => değer), note, onAdded, onSkipped }
   */
  function relationDraftCard(r, opts = {}) {
    const card = el('div', 'rel draft');
    const inputs = [];
    const mkInput = (value, title) => {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'draft-in';
      input.value = value || '';
      if (title) input.title = title;
      inputs.push(input);
      return input;
    };

    const fromIn = mkInput(r.from, 'Kaynak tablo');
    const toIn = mkInput(r.to, 'Hedef tablo');
    card.appendChild(fromIn);
    card.appendChild(el('span', 'arrow', '→'));
    card.appendChild(toIn);

    const pairsWrap = el('div', 'draft-pairs');
    const pairInputs = [];
    for (const p of relationPairsOf(r)) {
      const row = el('div', 'draft-pair');
      const pf = mkInput(p.from, 'Kaynak kolon');
      const pt = mkInput(p.to || p.from, 'Hedef kolon');
      row.appendChild(pf);
      row.appendChild(el('span', 'arrow', '='));
      row.appendChild(pt);
      pairsWrap.appendChild(row);
      pairInputs.push([pf, pt]);
    }
    card.appendChild(pairsWrap);

    const addBtn = el('button', 'mini primary', 'Ekle');
    const skipBtn = el('button', 'mini', 'Atla');
    const status = el('span', 'form-status');
    card.appendChild(addBtn);
    card.appendChild(skipBtn);
    card.appendChild(status);

    const setStatusText = (txt, kind) => {
      status.className = 'form-status' + (kind ? ' ' + kind : '');
      status.textContent = txt || '';
    };
    const lockCard = (tag) => {
      for (const input of inputs) input.disabled = true;
      addBtn.style.display = 'none';
      skipBtn.style.display = 'none';
      if (tag) card.appendChild(el('span', 'tag verified', tag));
    };

    const doAdd = async (silent = false) => {
      const from = fromIn.value.trim();
      const to = toIn.value.trim();
      const pairs = pairInputs
        .map(([a, b]) => ({ from: a.value.trim(), to: b.value.trim() || a.value.trim() }))
        .filter((p) => p.from);
      if (!from || !to || !pairs.length) {
        setStatusText('Tablo/kolon alanları boş olamaz.', 'err');
        return;
      }
      addBtn.disabled = true;
      skipBtn.disabled = true;
      setStatusText('Ekleniyor…', 'busy');
      try {
        const resolve = (v, dflt) => (typeof v === 'function' ? v() : (v || dflt));
        await postJson('/api/relations', {
          connection: connSel.value,
          database: state.database || dbSel.value || null,
          from,
          to,
          pairs,
          confidence: resolve(opts.confidence, 'medium'),
          source: resolve(opts.source, 'detected'),
          note: opts.note || 'SQL JOIN ifadesinden tespit edildi (doğrulanmadı).',
        });
        card.classList.add('done');
        lockCard('eklendi');
        setStatusText('', '');
        if (!silent && opts.onAdded) opts.onAdded({ from, to, pairs });
      } catch (err) {
        addBtn.disabled = false;
        skipBtn.disabled = false;
        setStatusText(err.message || String(err), 'err');
      }
    };
    card._add = doAdd;
    addBtn.addEventListener('click', () => doAdd(false));

    skipBtn.addEventListener('click', () => {
      card.classList.add('skipped');
      lockCard('atlandı');
      setStatusText('', '');
      if (opts.onSkipped) opts.onSkipped();
    });

    return card;
  }

  function renderScanPage() {
    const wrap = el('div', 'scan-page');

    wrap.appendChild(el('div', 'section-label', 'Sorgudan ilişki tara'));
    wrap.appendChild(el('div', 'hint',
      'SQL çalıştırılmaz; yalnızca FROM bölümündeki tablolar ve ' +
      '"alias.kolon = alias.kolon" eşitlikleri (JOIN ... ON veya WHERE) ayrıştırılır. ' +
      'Birden çok sorgu `GO` satırıyla ayrılabilir; hepsi tek seferde taranır. ' +
      'Aynı iki tablo arasındaki çoklu eşitlikler tek ilişkide (pairs) toplanır. ' +
      'Her ilişki düzenlenebilir taslak olarak sunulur; "Ekle" ya da "Tümünü Ekle" ile ' +
      'schema.yaml\'a yazılır; doğrulanmış kayıtlar ezilmez.'));

    const ta = document.createElement('textarea');
    ta.className = 'scan-sql';
    ta.value = state.scanQuery || '';
    ta.placeholder = 'select *\nfrom ANATAKIP a, TAKIBAT b, TKPSATIRLAR c\nwhere a.ANATKPDOSYANO = b.ANATKPDOSYANO\n  and a.ORGOID = b.ORGOID\n  and b.OID = c.TKP_OID';
    ta.setAttribute('aria-label', 'SQL sorgusu');
    ta.addEventListener('input', () => { state.scanQuery = ta.value; });

    const row = el('div', 'row');
    const conf = el('select');
    conf.setAttribute('aria-label', 'confidence');
    for (const v of ['medium', 'high', 'low']) {
      const o = document.createElement('option');
      o.value = v; o.textContent = `confidence: ${v}`; conf.appendChild(o);
    }
    const src = el('select');
    src.setAttribute('aria-label', 'source');
    for (const v of ['detected', 'tentative', 'verified']) {
      const o = document.createElement('option');
      o.value = v; o.textContent = `source: ${v}`; src.appendChild(o);
    }
    const previewBtn = el('button', 'primary', 'Tara');
    const status = el('span', 'form-status');
    row.appendChild(conf);
    row.appendChild(src);
    row.appendChild(previewBtn);
    row.appendChild(status);

    const results = el('div', 'scan-results');

    const pairLabel = (r) => (r.pairs || [])
      .map((p) => (p.to && p.to.toUpperCase() !== String(p.from).toUpperCase()
        ? `${p.from} → ${p.to}` : p.from))
      .join(', ');

    /* "mevcut" kontrolü: relationIsKnown (paylaşılan yardımcı) */

    /* Tek tek ekleme: relationDraftCard içindeki "Ekle" düğmesi yapar. */

    function showResults(found) {
      results.innerHTML = '';
      if (!found.length) {
        results.appendChild(el('div', 'empty', state.scanResult
          ? 'Sorguda ilişki bulunamadı.' : 'Sonuç yok.'));
        return;
      }
      results.appendChild(el('div', 'section-label',
        `Bulunan ilişkiler — ${found.length} (her biri düzenlenip tek tek eklenir)`));
      const list = el('div', 'rel-list');
      const draftCards = [];
      for (const r of found) {
        if (relationIsKnown(r)) {
          const item = el('div', 'rel');
          item.appendChild(el('span', null, r.from));
          item.appendChild(el('span', 'arrow', '→'));
          item.appendChild(el('span', null, r.to));
          item.appendChild(el('span', 'via', `(${pairLabel(r)})`));
          item.appendChild(el('span', 'tag verified', 'mevcut'));
          list.appendChild(item);
        } else {
          const card = relationDraftCard(r, {
            confidence: () => conf.value,
            source: () => src.value,
            note: 'SQL sorgusundan tarandı.',
            onAdded: () => reloadSchemaKeepSelection(),
          });
          draftCards.push(card);
          list.appendChild(card);
        }
      }
      results.appendChild(list);
      if (draftCards.length > 1) {
        const addAllBtn = el('button', 'primary', `Tümünü Ekle (${draftCards.length})`);
        addAllBtn.addEventListener('click', async () => {
          addAllBtn.disabled = true;
          addAllBtn.textContent = 'Ekleniyor…';
          let added = 0;
          for (const card of draftCards) {
            if (card.classList.contains('done') || card.classList.contains('skipped')) continue;
            await card._add(true);
            if (card.classList.contains('done')) added++;
          }
          addAllBtn.textContent = `${added} ilişki eklendi`;
          if (added) await reloadSchemaKeepSelection();
        });
        results.appendChild(addAllBtn);
      }
    }

    async function run() {
      const q = ta.value.trim();
      if (!q) {
        status.className = 'form-status err';
        status.textContent = 'SQL yapıştırın.';
        return;
      }
      previewBtn.disabled = true;
      status.className = 'form-status busy';
      status.textContent = 'Taranıyor…';
      try {
        const r = await postJson('/api/relations/scan', {
          connection: connSel.value,
          database: state.database || dbSel.value || null,
          query: q,
        });
        state.scanResult = r;
        const found = r.found || [];
        const missing = r.missingTables || [];
        status.className = 'form-status ' + (missing.length ? 'err' : 'ok');
        status.textContent = found.length
          ? `${found.length} ilişki bulundu; aşağıdan her birini düzenleyip tek tek ekleyin.` +
            (missing.length
              ? ` Şemada olmayan tablolar: ${missing.join(', ')} — önce "Şemayı Güncelle" yapın.`
              : '')
          : (r.message || 'İlişki bulunamadı.');
        showResults(found);
      } catch (err) {
        status.className = 'form-status err';
        status.textContent = err.message || String(err);
      } finally {
        previewBtn.disabled = false;
      }
    }

    previewBtn.addEventListener('click', () => run());

    wrap.appendChild(ta);
    wrap.appendChild(row);
    wrap.appendChild(results);
    tabBody.appendChild(wrap);

    if (state.scanResult) {
      showResults(state.scanResult.found || []);
    }
  }

  /* -------- AI'sız SQL üretimi (ilişki/tahmin grafiğinden) -------- */

  /* -------- AI'sız dinamik SQL üretimi (çoklu tablo + kriter) -------- */

  async function loadGenDetail(table) {
    if (state.genDetails[table]) return state.genDetails[table];
    const qs = new URLSearchParams({ connection: connSel.value });
    let database = state.database || dbSel.value || null;
    let tbl = table;
    if (String(table).includes('..')) {
      const [vt, t] = String(table).split('..');
      database = vt;
      tbl = t;
    }
    qs.set('table', tbl);
    if (database) qs.set('database', database);
    const res = await fetch(`/api/table?${qs}`);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || 'Tablo detayı alınamadı');
    const detail = {
      columns: (data.columns || []).map((c) => ({ name: c.name, type: c.type || '' })),
      indexes: data.indexes || [],
    };
    state.genDetails[table] = detail;
    return detail;
  }

  function renderGenPage() {
    const wrap = el('div', 'scan-page');

    wrap.appendChild(el('div', 'section-label', 'Dinamik SQL üret (AI yok)'));
    wrap.appendChild(el('div', 'hint',
      'Tabloları tek tek "Ekle" ile ekleyin (chip\'teki × kaldırır); sistem ilişki ' +
      'grafiğinde aralarında bağlantı (ara tablolar dahil) kurmaya çalışır. Bağlantı ' +
      'kurulamazsa uyarı verir ve elle ilişki tanımlamanızı ister. Her tabloda kolon ' +
      'seçip "Kriter Ekle" ile kriter eklenir; indeksli kolonlarda indeks ipucu SQL\'e ' +
      'yorum olarak düşer. Sorgu çalıştırılmaz.'));

    const s = state.schema;
    if (!s) {
      tabBody.appendChild(el('div', 'empty', 'Şema henüz yüklenmedi.'));
      return;
    }

    /* --- tablo ekleme (tek tek) --- */
    const pickPanel = el('div', 'gen-panel');
    const pickTitle = el('div', 'gen-table-name', `Sorgu tabloları (${state.genTables.length} ekli)`);
    pickPanel.appendChild(pickTitle);
    pickPanel.appendChild(el('div', 'hint', 'Arama ile filtreleyin, listeden bir tablo seçip "Ekle"ye basın. Eklenen tablo aşağıda chip olarak görünür; × ile kaldırılır.'));

    const filterEl = el('input', 'gen-filter');
    filterEl.type = 'search';
    filterEl.placeholder = 'Tablo ara…';
    filterEl.value = state.genFilter || '';
    filterEl.setAttribute('aria-label', 'Tablo ara');

    const pickSel = el('select', 'gen-multi');
    pickSel.size = 8;
    pickSel.setAttribute('aria-label', 'Eklenecek tablo');

    function fillOptions() {
      const f = (state.genFilter || '').toUpperCase();
      pickSel.innerHTML = '';
      let count = 0;
      for (const t of (s.tables || [])) {
        if (state.genTables.includes(t.name)) continue;
        if (f && !t.name.toUpperCase().includes(f)) continue;
        const o = document.createElement('option');
        o.value = t.name;
        o.textContent = t.name + (t.documented ? '  ✓' : '');
        pickSel.appendChild(o);
        count += 1;
      }
      if (!count) {
        const o = document.createElement('option');
        o.value = '';
        o.textContent = '(eklenebilir tablo yok)';
        pickSel.appendChild(o);
      }
    }
    fillOptions();
    filterEl.addEventListener('input', () => {
      state.genFilter = filterEl.value;
      fillOptions();
    });

    async function addGenTable(name) {
      if (!name || state.genTables.includes(name)) return;
      state.genTables.push(name);
      state.genSql = null;
      state.genResult = null;
      try { await loadGenDetail(name); } catch { /* detay alınamazsa kolonlar boş kalır */ }
      renderTab();
    }

    const pickRow = el('div', 'gen-crit');
    const addTableBtn = el('button', 'primary', 'Ekle');
    addTableBtn.addEventListener('click', () => addGenTable(pickSel.value));
    pickSel.addEventListener('dblclick', () => addGenTable(pickSel.value));
    pickRow.appendChild(pickSel);
    pickRow.appendChild(addTableBtn);

    const chips = el('div', 'gen-chips');
    for (const t of state.genTables) {
      const chip = el('span', 'gen-chip');
      chip.appendChild(document.createTextNode(t));
      const x = el('button', 'mini', '×');
      x.title = 'Kaldır';
      x.addEventListener('click', () => {
        state.genTables = state.genTables.filter((n) => n !== t);
        delete state.genJoinTypes[t];
        state.genSql = null;
        state.genResult = null;
        renderTab();
      });
      chip.appendChild(x);
      chips.appendChild(chip);
    }
    if (!state.genTables.length) chips.appendChild(el('span', 'hint', 'Henüz tablo eklenmedi.'));

    pickPanel.appendChild(filterEl);
    pickPanel.appendChild(pickRow);

    // Başka VT'den tablo ekleme (VT..TABLO biçimi).
    const extRow = el('div', 'gen-crit');
    const extInput = el('input');
    extInput.type = 'text';
    extInput.placeholder = 'Başka VT\'den tablo: VT..TABLO (ör. SICIL..KIMLIK)';
    extInput.setAttribute('aria-label', 'Başka VT tablosu');
    const extAddBtn = el('button', 'mini', 'Ekle');
    extAddBtn.addEventListener('click', () => {
      const v = extInput.value.trim();
      if (!v) return;
      addGenTable(v);
    });
    extRow.appendChild(extInput);
    extRow.appendChild(extAddBtn);
    pickPanel.appendChild(extRow);

    pickPanel.appendChild(chips);
    wrap.appendChild(pickPanel);

    /* --- kriter panelleri: kolon seç -> Kriter Ekle --- */
    const OPS = ['=', '<>', '>', '<', '>=', '<=', 'LIKE', 'IN', 'IS NULL', 'IS NOT NULL'];
    state.genTables.forEach((table, tableIdx) => {
      const detail = state.genDetails[table] || { columns: [], indexes: [] };
      const panel = el('div', 'gen-panel');
      const head = el('div', 'gen-table-name', table);
      if (detail.indexes.length) {
        head.appendChild(el('span', 'hint',
          ` · ${detail.indexes.length} indeks: ${detail.indexes.map((i) => i.name).join(', ')}`));
      }
      if (tableIdx > 0) {
        head.appendChild(document.createTextNode('  Join: '));
        const jtSel = el('select');
        jtSel.className = 'gen-join-type';
        jtSel.setAttribute('aria-label', `${table} join tipi`);
        for (const [v, lbl] of [['', '(varsayılan)'], ['left', 'LEFT OUTER'], ['inner', 'INNER']]) {
          const o = document.createElement('option');
          o.value = v;
          o.textContent = lbl;
          if ((state.genJoinTypes[table] || '') === v) o.selected = true;
          jtSel.appendChild(o);
        }
        jtSel.addEventListener('change', () => {
          if (jtSel.value) state.genJoinTypes[table] = jtSel.value;
          else delete state.genJoinTypes[table];
        });
        head.appendChild(jtSel);
      }
      panel.appendChild(head);

      const added = state.genCriteria[table] || (state.genCriteria[table] = []);
      if (!added.length) {
        panel.appendChild(el('div', 'hint', 'Henüz kriter yok; aşağıdan kolon seçip "Kriter Ekle"ye basın.'));
      } else {
        const list = el('div', 'gen-chips');
        added.forEach((c, idx) => {
          const chip = el('span', 'gen-chip');
          const colObj = detail.columns.find((x) => (x.name || x) === c.column);
          const isNum = colObj?.type && /^(int|integer|smallint|tinyint|bigint|numeric|decimal|float|double|real|money|smallmoney|bit)\b/i.test(colObj.type);
          const txt = String(c.op || '').startsWith('IS')
            ? `${c.column} ${c.op}`
            : (isNum ? `${c.column} ${c.op || '='} ${c.value ?? ''}` : `${c.column} ${c.op || '='} '${c.value ?? ''}'`);
          chip.appendChild(document.createTextNode(txt));
          const x = el('button', 'mini', '×');
          x.title = 'Kriteri kaldır';
          x.addEventListener('click', () => {
            added.splice(idx, 1);
            renderTab();
          });
          chip.appendChild(x);
          list.appendChild(chip);
        });
        panel.appendChild(list);
      }

      const brow = el('div', 'gen-crit');
      const colSel = el('select');
      colSel.setAttribute('aria-label', `${table} kolon`);
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '(kolon seç)';
      colSel.appendChild(empty);
      for (const c of detail.columns) {
        const o = document.createElement('option');
        o.value = c.name || c;
        o.textContent = c.type ? `${c.name || c} (${c.type})` : (c.name || c);
        colSel.appendChild(o);
      }

      const opSel = el('select');
      opSel.setAttribute('aria-label', 'Operatör');
      for (const op of OPS) {
        const o = document.createElement('option');
        o.value = op;
        o.textContent = op;
        opSel.appendChild(o);
      }

      const valEl = el('input');
      valEl.type = 'text';
      valEl.placeholder = 'değer (IN için: a, b, c)';
      valEl.setAttribute('aria-label', 'Değer');
      const NUMERIC_RE_UI = /^(int|integer|smallint|tinyint|bigint|numeric|decimal|float|double|real|money|smallmoney|bit)\b/i;
      colSel.addEventListener('change', () => {
        const colObj = detail.columns.find((c) => (c.name || c) === colSel.value);
        const isNum = colObj?.type && NUMERIC_RE_UI.test(colObj.type);
        valEl.placeholder = isNum ? 'sayı (tırnaksız yazılır)' : 'değer (IN için: a, b, c)';
      });
      opSel.addEventListener('change', () => {
        valEl.disabled = opSel.value.startsWith('IS');
      });

      const critStatus = el('span', 'form-status');
      const addCritBtn = el('button', 'primary', 'Kriter Ekle');
      addCritBtn.addEventListener('click', () => {
        if (!colSel.value) {
          critStatus.className = 'form-status err';
          critStatus.textContent = 'Önce kolon seçin.';
          return;
        }
        added.push({ column: colSel.value, op: opSel.value, value: valEl.disabled ? '' : valEl.value });
        renderTab();
      });

      brow.appendChild(colSel);
      brow.appendChild(opSel);
      brow.appendChild(valEl);
      brow.appendChild(addCritBtn);
      brow.appendChild(critStatus);
      panel.appendChild(brow);
      wrap.appendChild(panel);
    });

    /* --- elle ilişki (bağlanamayan tablolar için) --- */
    const relPanel = el('div', 'gen-panel');
    relPanel.appendChild(el('div', 'gen-table-name', 'Elle ilişki tanımla (bağlantı kurulamazsa)'));
    if (state.genManual.length) {
      const list = el('div', 'rel-list');
      for (const m of state.genManual) {
        const item = el('div', 'rel');
        item.appendChild(el('span', null, m.from));
        item.appendChild(el('span', 'arrow', '→'));
        item.appendChild(el('span', null, m.to));
        const lbl = (m.pairs || []).map((p) => (p.to && p.to.toUpperCase() !== String(p.from).toUpperCase() ? `${p.from} → ${p.to}` : p.from)).join(', ');
        item.appendChild(el('span', 'via', `(${lbl})`));
        const del = el('button', 'mini', 'Sil');
        del.addEventListener('click', () => {
          state.genManual = state.genManual.filter((x) => x !== m);
          renderTab();
        });
        item.appendChild(del);
        list.appendChild(item);
      }
      relPanel.appendChild(list);
    }

    const mRow = el('div', 'gen-crit');
    const mFrom = el('select');
    mFrom.setAttribute('aria-label', 'Kaynak tablo');
    const mFromCol = el('select');
    mFromCol.setAttribute('aria-label', 'Kaynak kolon');
    const mTo = el('select');
    mTo.setAttribute('aria-label', 'Hedef tablo');
    const mToCol = el('select');
    mToCol.setAttribute('aria-label', 'Hedef kolon');
    async function fillManualCols(tableSel, colSel) {
      colSel.innerHTML = '';
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = '(kolon seç)';
      colSel.appendChild(empty);
      const t = tableSel.value;
      if (!t) return;
      try {
        const d = await loadGenDetail(t);
        for (const c of d.columns) {
          const o = document.createElement('option');
          o.value = c.name || c;
          o.textContent = c.type ? `${c.name || c} (${c.type})` : (c.name || c);
          colSel.appendChild(o);
        }
      } catch { /* tablo detayı alınamazsa boş kalır */ }
    }
    for (const t of state.genTables) {
      for (const sel of [mFrom, mTo]) {
        const o = document.createElement('option');
        o.value = t;
        o.textContent = t;
        sel.appendChild(o);
      }
    }
    mFrom.addEventListener('change', () => fillManualCols(mFrom, mFromCol));
    mTo.addEventListener('change', () => fillManualCols(mTo, mToCol));
    const mAdd = el('button', 'mini', '+ İlişki ekle');
    const mSaveLabel = el('label', 'hint');
    const mSave = document.createElement('input');
    mSave.type = 'checkbox';
    mSaveLabel.appendChild(mSave);
    mSaveLabel.appendChild(document.createTextNode(' schema.yaml\'a da kaydet'));
    const mStatus = el('span', 'form-status');
    mAdd.addEventListener('click', async () => {
      const from = mFrom.value;
      const to = mTo.value;
      const fc = mFromCol.value;
      const tc = mToCol.value || fc;
      if (!from || !to || !fc) {
        mStatus.className = 'form-status err';
        mStatus.textContent = 'Kaynak/hedef tablo ve kaynak kolon seçin.';
        return;
      }
      const rel = { from, to, pairs: [{ from: fc, to: tc }] };
      state.genManual.push(rel);
      if (mSave.checked) {
        try {
          await postJson('/api/relations', {
            connection: connSel.value,
            from, to, pairs: rel.pairs,
            confidence: 'high', source: 'verified',
            note: 'Dinamik SQL ekranından elle tanımlandı.',
          });
          await reloadSchemaKeepSelection();
        } catch (err) {
          mStatus.className = 'form-status err';
          mStatus.textContent = 'schema.yaml kaydı başarısız: ' + (err.message || err);
        }
      }
      renderTab();
    });
    mRow.appendChild(mFrom);
    mRow.appendChild(mFromCol);
    mRow.appendChild(el('span', 'arrow', '→'));
    mRow.appendChild(mTo);
    mRow.appendChild(mToCol);
    mRow.appendChild(mAdd);
    mRow.appendChild(mSaveLabel);
    mRow.appendChild(mStatus);
    relPanel.appendChild(mRow);
    relPanel.appendChild(el('div', 'hint', 'Bağlantı kurulamadığında burada iki tabloyu kolonlarıyla eşleştirin; sorgu yeniden üretildiğinde kullanılır.'));
    wrap.appendChild(relPanel);

    /* --- üretim --- */
    const row = el('div', 'row');
    const limitEl = el('input');
    limitEl.type = 'number';
    limitEl.value = '100';
    limitEl.min = '0';
    limitEl.style.width = '80px';
    limitEl.title = 'TOP değeri (0 = sınırsız)';
    const predLabel = el('label', 'hint');
    const predChk = document.createElement('input');
    predChk.type = 'checkbox';
    predChk.checked = true;
    predLabel.appendChild(predChk);
    predLabel.appendChild(document.createTextNode(' tahmin ilişkilerini de kullan'));
    const joinSel = el('select');
    joinSel.setAttribute('aria-label', 'Varsayılan join tipi');
    joinSel.title = 'Varsayılan join tipi (tablo bazında değiştirilebilir)';
    for (const [v, lbl] of [['left', 'LEFT OUTER JOIN'], ['inner', 'INNER JOIN']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = lbl;
      if (state.genJoinType === v) o.selected = true;
      joinSel.appendChild(o);
    }
    joinSel.addEventListener('change', () => { state.genJoinType = joinSel.value; });
    const genBtn = el('button', 'primary', 'Sorguyu Üret');
    const status = el('span', 'form-status');
    row.appendChild(limitEl);
    row.appendChild(predLabel);
    row.appendChild(joinSel);
    row.appendChild(genBtn);
    row.appendChild(status);
    wrap.appendChild(row);

    if (state.genResult?.warnings?.length) {
      const warn = el('div', 'error-box');
      warn.innerHTML = state.genResult.warnings.map((w) => `⚠️ ${w}`).join('<br>');
      wrap.appendChild(warn);
    }

    const ta = document.createElement('textarea');
    ta.className = 'scan-sql';
    ta.spellcheck = false;
    ta.setAttribute('aria-label', 'Üretilen SQL');
    ta.value = state.genSql || '';
    ta.placeholder = 'Tablo seçip kriter girdikten sonra "Sorguyu Üret"e basın.';

    const actRow = el('div', 'row');
    const gotoBtn = el('button', null, 'SQL sekmesine aktar');
    const copyBtn = el('button', null, 'Kopyala');
    const planBtn = el('button', null, 'Query Planı Test Et');
    const planBox = el('div', 'plan-panel');
    actRow.appendChild(gotoBtn);
    actRow.appendChild(copyBtn);
    actRow.appendChild(planBtn);
    planBtn.addEventListener('click', () => runPlanTest(ta.value, planBtn, planBox));

    genBtn.addEventListener('click', async () => {
      if (!state.genTables.length) {
        status.className = 'form-status err';
        status.textContent = 'Önce en az bir tablo seçin.';
        return;
      }
      genBtn.disabled = true;
      status.className = 'form-status busy';
      status.textContent = 'Üretiliyor…';
      try {
        const criteria = {};
        for (const t of state.genTables) {
          criteria[t] = (state.genCriteria[t] || []).filter((c) => c.column);
        }
        const r = await postJson('/api/sqlgen/custom', {
          connection: connSel.value,
          database: state.database || dbSel.value || null,
          tables: state.genTables,
          criteria,
          manualRelations: state.genManual,
          includePredictions: predChk.checked,
          limit: Number(limitEl.value || 0),
          joinType: state.genJoinType,
          joinTypesByTable: { ...state.genJoinTypes },
        });
        state.genSql = r.sql || '';
        state.genResult = r;
        ta.value = state.genSql;
        renderTab();
      } catch (err) {
        status.className = 'form-status err';
        status.textContent = err.message || String(err);
        genBtn.disabled = false;
      }
    });

    gotoBtn.addEventListener('click', () => {
      state.sqlText = ta.value || state.genSql || '';
      state.sqlResult = null;
      setTab('sql');
    });
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(ta.value);
        status.className = 'form-status ok';
        status.textContent = 'Panoya kopyalandı.';
      } catch {
        ta.select();
        document.execCommand('copy');
      }
    });

    wrap.appendChild(ta);
    wrap.appendChild(actRow);
    wrap.appendChild(planBox);
    tabBody.appendChild(wrap);
  }

  /* -------- query plan testi sonuçları -------- */

  function showPlanResult(box, r) {
    box.innerHTML = '';
    box.classList.remove('hidden');
    if (!r) return;
    if (r.error) {
      const eb = el('div', 'error-box', 'Plan hatası: ' + r.error);
      box.appendChild(eb);
      if (r.suggestion) box.appendChild(el('div', 'finding warn', 'Öneri: ' + r.suggestion));
      return;
    }
    const findings = r.analysis?.findings || [];
    for (const f of findings) {
      const d = el('div', 'finding ' + (f.level || ''));
      d.appendChild(el('div', null, `${f.level === 'ok' ? '✓' : f.level === 'warn' ? '⚠️' : '✗'} ${f.message}`));
      if (f.suggestion) {
        const s = el('div', 'sugg', 'Öneri: ' + f.suggestion);
        d.appendChild(s);
      }
      box.appendChild(d);
    }
    if (r.plan) {
      const pre = el('pre', 'plan-pre', r.plan);
      box.appendChild(pre);
    }
  }

  async function runPlanTest(sql, btn, box) {
    const q = String(sql || '').trim();
    if (!q) { showPlanResult(box, { error: 'Önce bir SQL üretin veya yazın.' }); return; }
    if (btn) btn.disabled = true;
    box.innerHTML = '';
    box.appendChild(el('div', 'hint', 'Plan alınıyor…'));
    try {
      const r = await postJson('/api/plan', {
        connection: connSel.value,
        database: state.database || dbSel.value || null,
        sql: q,
        includeRowCounts: true,
      });
      showPlanResult(box, r);
    } catch (err) {
      showPlanResult(box, { error: err.message || String(err) });
    } finally {
      if (btn) btn.disabled = false;
    }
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

    const onEdit = (r) => { state.editingRelation = r; renderTab(); };

    tabBody.appendChild(el('div', 'section-label', `Kesin ilişkiler (schema.yaml) — ${verified.length}`));
    if (!verified.length) {
      tabBody.appendChild(el('div', 'empty', 'Bu tablo için tanımlı kesin ilişki yok.'));
    } else {
      const list = el('div', 'rel-list');
      for (const r of verified) {
        list.appendChild(relRow(r, false, { onEdit, onDelete: deleteRelation }));
      }
      tabBody.appendChild(list);
    }

    tabBody.appendChild(el('div', 'section-label pred', `Tahminler (doğrulanmadı, işlem yapılmaz) — ${preds.length}`));
    if (!preds.length) {
      tabBody.appendChild(el('div', 'empty', 'Tahmin yok.'));
    } else {
      const list = el('div', 'rel-list');
      for (const r of preds) {
        list.appendChild(relRow(r, true, { onPromote: promoteRelation, onEdit, onDelete: deleteRelation }));
      }
      tabBody.appendChild(list);
    }

    const label = state.editingRelation ? 'İlişkiyi düzenle (schema.yaml)' : 'İlişki ekle / güncelle (schema.yaml)';
    tabBody.appendChild(el('div', 'section-label', label));
    tabBody.appendChild(relationForm(d, { original: state.editingRelation || null }));
  }

  function renderSample(d) {
    if (d.sample?.error) {
      tabBody.appendChild(el('div', 'error-box', d.sample.error));
      return;
    }
    const rows = d.sample?.rows || [];
    tabBody.appendChild(
      el('div', 'section-label', `İlk ${rows.length} satır · sıralama yok (örnek)`),
    );
    const cols = (d.sample?.columns || []).map((c) => ({ key: c, label: c }));
    tabBody.appendChild(dataTable(cols, rows, { emptyText: 'Tabloda kayıt yok.' }));
  }

  /* ---------------- grafik ---------------- */

  function renderGraph(d) {
    const s = state.schema;
    const name = d.table.toUpperCase();
    const verified = (s?.relations || []).filter(
      (r) => r.from.toUpperCase() === name || r.to.toUpperCase() === name,
    );
    const allPreds = (s?.predictions || []).filter(
      (r) => r.from.toUpperCase() === name || r.to.toUpperCase() === name,
    );
    // Tahminleri skora göre sırala; grafikte en iyi MAX_PREDS tanesi çizilir.
    const MAX_PREDS = 8;
    const sortedPreds = [...allPreds].sort((a, b) => (b.score || 0) - (a.score || 0));
    const preds = sortedPreds.slice(0, MAX_PREDS);
    const hiddenPredCount = sortedPreds.length - preds.length;

    const wrap = el('div', 'graph-wrap');
    const legend = el('div', 'graph-legend');
    const l1 = el('span');
    l1.appendChild(el('span', 'line'));
    l1.appendChild(document.createTextNode('kesin ilişki'));
    const l2 = el('span');
    l2.appendChild(el('span', 'line pred'));
    l2.appendChild(document.createTextNode('tahmin (tıklanamaz)'));
    const l3 = el('span');
    l3.appendChild(el('span', 'line missing'));
    l3.appendChild(document.createTextNode('hedef bu VT\'de yok'));
    legend.appendChild(l1);
    legend.appendChild(l2);
    legend.appendChild(l3);
    const resetBtn = el('button', 'mini', 'Sıfırla');
    resetBtn.title = 'Yakınlaştırmayı sıfırla';
    legend.appendChild(resetBtn);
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
      neighbors.push({ name: other, via: r.via, pred: false, missing: Boolean(r.targetMissing) });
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

    const edgeGroups = [];
    const nodeGroups = new Map();

    const drawEdge = (from, to, pred, label) => {
      const p1 = positions.get(from.toUpperCase());
      const p2 = positions.get(to.toUpperCase());
      if (!p1 || !p2) return;
      const g = document.createElementNS(ns, 'g');
      g.setAttribute('class', 'edge-group');
      g.dataset.a = from.toUpperCase();
      g.dataset.b = to.toUpperCase();
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', p1.x); line.setAttribute('y1', p1.y);
      line.setAttribute('x2', p2.x); line.setAttribute('y2', p2.y);
      line.setAttribute('class', 'edge' + (pred ? ' pred' : ''));
      if (label) {
        const title = document.createElementNS(ns, 'title');
        title.textContent = label;
        line.appendChild(title);
      }
      g.appendChild(line);
      if (label) {
        const t = document.createElementNS(ns, 'text');
        t.setAttribute('x', (p1.x + p2.x) / 2);
        t.setAttribute('y', (p1.y + p2.y) / 2 - 4);
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('class', 'edge-label');
        t.textContent = label;
        g.appendChild(t);
      }
      svg.appendChild(g);
      edgeGroups.push(g);
    };

    const edgeLabel = (r) => {
      const pairs = Array.isArray(r.pairs) && r.pairs.length
        ? r.pairs
        : (r.via ? [{ from: r.via, to: r.toVia || r.via }] : []);
      return pairs
        .map((p) => (p.to && p.to.toUpperCase() !== String(p.from).toUpperCase()
          ? `${p.from}→${p.to}`
          : p.from))
        .join(', ');
    };
    for (const r of verified) drawEdge(r.from, r.to, false, edgeLabel(r));
    for (const r of preds) drawEdge(r.from, r.to, true, edgeLabel(r));

    const highlight = (node) => {
      const linked = new Set([node]);
      for (const g of edgeGroups) {
        const hit = g.dataset.a === node || g.dataset.b === node;
        g.classList.toggle('highlight', hit);
        g.classList.toggle('dim', !hit);
        if (hit) {
          linked.add(g.dataset.a);
          linked.add(g.dataset.b);
        }
      }
      for (const [n, g] of nodeGroups) {
        g.classList.toggle('dim', !linked.has(n));
      }
    };
    const clearHighlight = () => {
      for (const g of edgeGroups) g.classList.remove('highlight', 'dim');
      for (const g of nodeGroups.values()) g.classList.remove('dim');
    };

    const drawNode = (label, x, y, center, pred, missing) => {
      const g = document.createElementNS(ns, 'g');
      g.setAttribute('class', 'node' + (center ? ' center' : '') + (pred ? ' pred' : '') + (missing ? ' missing' : ''));
      g.dataset.node = label.toUpperCase();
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
      if (!center && !pred && !missing) {
        g.style.cursor = 'pointer';
        g.addEventListener('click', () => selectTable(label));
      }
      g.addEventListener('mouseenter', () => highlight(label.toUpperCase()));
      g.addEventListener('mouseleave', clearHighlight);
      svg.appendChild(g);
      nodeGroups.set(label.toUpperCase(), g);
    };

    drawNode(name, cx, cy, true, false, false);
    for (const n of neighbors) {
      const p = positions.get(n.name.toUpperCase());
      drawNode(n.name, p.x, p.y, false, n.pred, n.missing);
    }

    // Gizlenen tahminler için özet düğüm (tıklayınca İlişkiler sekmesi).
    if (hiddenPredCount > 0) {
      const label = `+${hiddenPredCount} tahmin daha`;
      const g = document.createElementNS(ns, 'g');
      g.setAttribute('class', 'node pred more');
      const w = Math.max(110, label.length * 7 + 20);
      const x = cx, y = H - 26;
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
      g.style.cursor = 'pointer';
      g.addEventListener('click', () => setTab('relations'));
      svg.appendChild(g);
    }

    // Zoom (tekerlek) + pan (sürükle) — viewBox manipülasyonu.
    let vb = { x: 0, y: 0, w: W, h: H };
    const applyVb = () => svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      const mx = vb.x + ((e.clientX - rect.left) / rect.width) * vb.w;
      const my = vb.y + ((e.clientY - rect.top) / rect.height) * vb.h;
      const nw = Math.min(W * 4, Math.max(W / 4, vb.w * k));
      const nh = nw * (H / W);
      vb.x = mx - ((mx - vb.x) * (nw / vb.w));
      vb.y = my - ((my - vb.y) * (nh / vb.h));
      vb.w = nw; vb.h = nh;
      applyVb();
    }, { passive: false });

    let drag = null;
    const onMove = (e) => {
      if (!drag) return;
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      vb.x = drag.vb.x - ((e.clientX - drag.x) / rect.width) * drag.vb.w;
      vb.y = drag.vb.y - ((e.clientY - drag.y) / rect.height) * drag.vb.h;
      applyVb();
    };
    const onUp = () => {
      drag = null;
      svg.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, vb: { ...vb } };
      svg.classList.add('dragging');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    resetBtn.addEventListener('click', () => {
      vb = { x: 0, y: 0, w: W, h: H };
      applyVb();
    });

    wrap.appendChild(svg);
    if (!neighbors.length) {
      wrap.appendChild(el('div', 'hint', 'Bu tablo için ilişki/tahmin yok.'));
    }
    tabBody.appendChild(wrap);
  }

  /* ---------------- İşlem Günlüğü (trace) ---------------- */

  function stopTraceAuto() {
    if (state.trace.timer) {
      clearInterval(state.trace.timer);
      state.trace.timer = null;
    }
    state.trace.auto = false;
  }

  function traceQueryString() {
    const t = state.trace;
    const params = new URLSearchParams();
    params.set('limit', '300');
    if (t.kind && t.kind !== 'all') params.set('kind', t.kind);
    if (t.errorsOnly) params.set('errorsOnly', '1');
    if (t.q.trim()) params.set('q', t.q.trim());
    return params.toString();
  }

  async function loadTrace() {
    const t = state.trace;
    try {
      const res = await fetch('/api/trace?' + traceQueryString());
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Günlük alınamadı');
      t.entries = Array.isArray(data.entries) ? data.entries : [];
      t.debugEnabled = Boolean(data.debugEnabled);
      t.max = data.max || t.max;
      t.total = data.total ?? t.entries.length;
      return true;
    } catch (err) {
      t.error = err.message || String(err);
      return false;
    }
  }

  function renderTracePage() {
    const t = state.trace;
    const wrap = el('div', 'trace-wrap');

    const toolbar = el('div', 'trace-toolbar');
    const refreshBtn = el('button', null, 'Yenile');
    const autoLabel = el('label');
    const autoCb = document.createElement('input');
    autoCb.type = 'checkbox';
    autoCb.checked = t.auto;
    autoLabel.appendChild(autoCb);
    autoLabel.appendChild(document.createTextNode('Otomatik yenile (2 sn)'));
    const clearBtn = el('button', null, 'Temizle');

    const kindSel = document.createElement('select');
    for (const [val, label] of [
      ['all', 'Tüm işlemler'],
      ['query', 'Sorgu'],
      ['plan', 'Plan'],
      ['schema', 'Şema'],
      ['table', 'Tablo'],
      ['sqlgen', 'SQL üret'],
      ['test', 'Bağlantı testi'],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (t.kind === val) o.selected = true;
      kindSel.appendChild(o);
    }

    const errLabel = el('label');
    const errCb = document.createElement('input');
    errCb.type = 'checkbox';
    errCb.checked = t.errorsOnly;
    errLabel.appendChild(errCb);
    errLabel.appendChild(document.createTextNode('Sadece hatalar'));

    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Filtrele (bağlantı, SQL, hata…)';
    search.value = t.q;

    const info = el('span', 'hint', '');

    toolbar.appendChild(refreshBtn);
    toolbar.appendChild(autoLabel);
    toolbar.appendChild(clearBtn);
    toolbar.appendChild(kindSel);
    toolbar.appendChild(errLabel);
    toolbar.appendChild(search);
    toolbar.appendChild(info);
    wrap.appendChild(toolbar);

    const tableWrap = el('div', 'table-wrap');
    const table = document.createElement('table');
    table.className = 'trace-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const h of ['Zaman', 'Tür', 'İşlem', 'Bağlantı', 'VT', 'Süre', 'Satır', 'Durum', 'SQL / Hata']) {
      const th = document.createElement('th');
      th.textContent = h;
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    wrap.appendChild(tableWrap);

    const paint = () => {
      tbody.innerHTML = '';
      info.textContent = `${t.entries.length} / ${t.total} kayıt · kapasite ${t.max}` +
        (t.debugEnabled ? ' · DATABASEMCP_DEBUG açık' : '');
      if (!t.entries.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 9;
        td.className = 'empty';
        td.textContent = t.error ? `Günlük alınamadı: ${t.error}` : 'Henüz işlem kaydı yok.';
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }
      for (const e of [...t.entries].reverse()) {
        const tr = document.createElement('tr');
        if (!e.success) tr.className = 'fail';
        const ts = e.ts ? new Date(e.ts).toLocaleTimeString('tr-TR') : '—';
        const cells = [
          ts,
          e.kind || '—',
          e.op || '—',
          e.connection || '—',
          e.database || '—',
          e.durationMs != null ? `${e.durationMs} ms` : '—',
          e.rowCount != null ? String(e.rowCount) : '—',
          e.success ? 'OK' : 'HATA',
          e.error || e.sql || (e.meta ? JSON.stringify(e.meta) : '—'),
        ];
        cells.forEach((val, i) => {
          const td = document.createElement('td');
          td.textContent = val;
          if (i === 7) td.className = e.success ? 'ok' : 'err';
          if (i === 8) {
            td.className = 'sql';
            td.title = val;
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
    };

    const refresh = async () => {
      await loadTrace();
      paint();
    };

    refreshBtn.addEventListener('click', refresh);
    clearBtn.addEventListener('click', async () => {
      try {
        await fetch('/api/trace/clear', { method: 'POST' });
      } catch { /* yoksay */ }
      await refresh();
    });
    kindSel.addEventListener('change', () => { t.kind = kindSel.value; refresh(); });
    errCb.addEventListener('change', () => { t.errorsOnly = errCb.checked; refresh(); });
    let searchTimer = null;
    search.addEventListener('input', () => {
      t.q = search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refresh, 250);
    });
    autoCb.addEventListener('change', () => {
      t.auto = autoCb.checked;
      if (t.timer) { clearInterval(t.timer); t.timer = null; }
      if (t.auto) t.timer = setInterval(refresh, 2000);
    });

    tabBody.appendChild(wrap);
    paint();
    refresh();
    if (t.auto && !t.timer) t.timer = setInterval(refresh, 2000);
  }

  /* ---------------- SQL (debug) ---------------- */

  function renderSql() {
    const wrap = el('div', 'sql-wrap');
    const toolbar = el('div', 'sql-toolbar');
    const runBtn = el('button', 'primary', 'Çalıştır');
    const planBtn = el('button', null, 'Query Planı Test Et');
    const meta = el('span', 'hint', 'Ctrl+Enter ile çalıştır');
    toolbar.appendChild(runBtn);
    toolbar.appendChild(planBtn);
    toolbar.appendChild(meta);
    wrap.appendChild(toolbar);

    const ta = el('textarea');
    ta.id = 'query';
    ta.spellcheck = false;
    ta.placeholder = 'SELECT ...';
    ta.value = state.sqlText || 'SELECT 1 AS test';
    ta.addEventListener('input', () => { state.sqlText = ta.value; });
    wrap.appendChild(ta);

    const planBox = el('div', 'plan-panel');
    const detectedBox = el('div', 'plan-panel');
    planBtn.addEventListener('click', () => runPlanTest(ta.value, planBtn, planBox));

    const results = el('div', 'results');
    const head = el('div', 'results-head');
    const metaEl = el('span', null, state.sqlResult ? state.sqlResult.meta : 'Henüz sorgu çalıştırılmadı.');
    head.appendChild(metaEl);
    head.appendChild(el('span', 'spacer'));
    results.appendChild(head);
    const tw = el('div', 'table-wrap');
    results.appendChild(tw);
    wrap.appendChild(planBox);
    wrap.appendChild(detectedBox);
    wrap.appendChild(results);

    const paint = () => {
      tw.innerHTML = '';
      detectedBox.innerHTML = '';
      const r = state.sqlResult;
      // Tespit edilen ilişkiler toplu kaydedilmez; her biri düzenlenip tek tek eklenir.
      const detected = ((r && r.detectedRelations) || []).filter((x) => !relationIsKnown(x));
      if (detected.length) {
        detectedBox.appendChild(el('div', 'section-label',
          `Tespit edilen ilişkiler — ${detected.length} (düzenleyip tek tek ekleyin)`));
        const list = el('div', 'rel-list');
        for (const rel of detected) {
          list.appendChild(relationDraftCard(rel, {
            onAdded: () => reloadSchemaKeepSelection(),
          }));
        }
        detectedBox.appendChild(list);
      }
      if (!r) { tw.appendChild(el('div', 'empty', 'Sonuçlar burada görünecek.')); return; }
      if (r.error) { tw.appendChild(el('div', 'error-box', r.error)); return; }
      const cols = (r.columns && r.columns.length ? r.columns : Object.keys(r.rows[0] || {})).map((c) => ({ key: c, label: c }));
      tw.appendChild(dataTable(cols, r.rows, { emptyText: 'Sonuç kümesi boş.' }));
    };
    paint();

    const run = async () => {
      const connection = connSel.value;
      const database = dbSel.value || state.database || null;
      const query = ta.value;
      if (!connection) { setStatus('Önce bir bağlantı seçin', 'err'); return; }
      if (!query.trim()) { setStatus('Sorgu boş', 'err'); return; }
      runBtn.disabled = true;
      setStatus('Çalışıyor…', '');
      metaEl.textContent = `Sorgu çalıştırılıyor… (VT: ${database || '—'})`;
      try {
        const res = await fetch('/api/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connection, database, query }),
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
            detectedRelations: data.detectedRelations || [],
            meta: `${data.rowCount} satır · ${data.durationMs} ms · ${data.connection} · VT: ${data.database || '—'} (${data.type})`,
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

  connSel.addEventListener('change', () => loadDatabases());
  dbSel.addEventListener('change', () => {
    const connection = connSel.value;
    const database = dbSel.value;
    if (connection && database) localStorage.setItem(dbStorageKey(connection), database);
    state.database = database;
    setDbChip(database, null, `Sorgular "${database}" veritabanında çalışır.`);
    loadSchema(false);
  });
  $('btn-refresh').addEventListener('click', () => loadSchema(true));
  $('btn-sync-schema').addEventListener('click', async () => {
    const connection = connSel.value;
    if (!connection) return;
    const btn = $('btn-sync-schema');
    btn.disabled = true;
    setStatus('Şema canlıdan güncelleniyor…', '');
    try {
      const r = await postJson('/api/schema/sync', {
        connection,
        database: state.database || dbSel.value || null,
      });
      const res = r.results?.[0] || {};
      setStatus(
        `Şema güncellendi: ${res.tables ?? '?'} tablo, ${res.stale ?? 0} stale` +
        (res.updatedAt ? ` (${res.updatedAt})` : ''),
        'ok',
      );
      await loadSchema(true);
    } catch (err) {
      setStatus('Şema güncellenemedi: ' + (err.message || err), 'err');
    } finally {
      btn.disabled = false;
    }
  });
  searchEl.addEventListener('input', () => {
    state.filter = searchEl.value;
    renderSidebar();
  });
  rowCountsEl?.addEventListener('change', () => {
    state.showRowCounts = rowCountsEl.checked;
    loadSchema(false);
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

  $('btn-connections').addEventListener('click', openConnections);
  $('btn-conn-close').addEventListener('click', () => closeModal('connections-modal'));
  $('btn-conn-new').addEventListener('click', () => showConnForm(null));
  $('cf-cancel').addEventListener('click', hideConnForm);
  $('conn-form').addEventListener('submit', saveConnForm);
  $('cf-test').addEventListener('click', testConnForm);
  $('cf-type').addEventListener('change', () => {
    const type = $('cf-type').value;
    const port = $('cf-port');
    if (!port.value || port.value === '4300' || port.value === '5432') {
      port.value = type === 'pg' ? 5432 : 4300;
    }
    const charset = $('cf-charset');
    if (!charset.value || charset.value === 'cp1254' || charset.value === 'UTF-8') {
      charset.value = type === 'pg' ? 'UTF-8' : 'cp1254';
    }
  });

  for (const id of ['debug-modal', 'about-modal', 'connections-modal']) {
    $(id).addEventListener('click', (e) => { if (e.target === $(id)) closeModal(id); });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal('debug-modal');
      closeModal('about-modal');
      closeModal('connections-modal');
    }
  });

  loadConnections();
})();
