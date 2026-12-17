/**
 * databaseMCP — ilişki verisinden deterministik SQL üretimi.
 *
 * LLM/AI kullanılmaz: yalnızca schema.yaml ilişkileri (verified + tahminler)
 * ve canlı şemadaki tablo adları kullanılır. Üretilen SQL keşif amaçlıdır;
 * tahminler varsayılan olarak yorum satırı olarak eklenir, çalıştırılmaz.
 */

/** İlişkinin kolon çiftlerini normalize eder. */
function relPairs(r) {
  if (Array.isArray(r?.pairs) && r.pairs.length) {
    return r.pairs
      .map((p) => ({ from: String(p?.from || '').trim(), to: String(p?.to || '').trim() }))
      .filter((p) => p.from && p.to);
  }
  if (r?.via) {
    return [{ from: String(r.via), to: String(r.toVia || r.via) }];
  }
  return [];
}

/** Sıralı takma ad üretir: a..z, a1..z1, ... */
function aliasFactory() {
  // 'a' merkez tabloya ait; ilk üretilen takma ad 'b'.
  let i = 1;
  return () => {
    const letter = String.fromCharCode(97 + (i % 26));
    const round = Math.floor(i / 26);
    i += 1;
    return round ? `${letter}${round}` : letter;
  };
}

/**
 * Merkez tablodan başlayıp ilişki grafiğinde SELECT + LEFT JOIN SQL üretir.
 * @param {object} opts
 * @param {string} opts.table merkez tablo
 * @param {Array<object>} opts.relations schema.yaml ilişkileri
 * @param {Array<object>} opts.predictions canlı/sözlük tahminleri
 * @param {number} [opts.depth] join derinliği (1-3)
 * @param {boolean} [opts.includePredictions] tahminleri aktif join yap
 * @param {number} [opts.limit] SELECT TOP değeri (0 = sınır yok)
 * @param {number} [opts.maxJoins] güvenlik sınırı
 * @returns {{sql:string, joins:number, predicted:number, tables:string[]}}
 */
export function generateSql({
  table,
  relations = [],
  predictions = [],
  depth = 2,
  includePredictions = false,
  limit = 100,
  maxJoins = 12,
} = {}) {
  const center = String(table || '').trim();
  if (!center) throw new Error('Merkez tablo (table) gerekli.');

  const maxDepth = Math.min(Math.max(Number(depth) || 1, 1), 3);
  const maxJoinsN = Math.min(Math.max(Number(maxJoins) || 5, 1), 30);
  const topN = Number(limit);
  const hasTop = Number.isFinite(topN) && topN > 0;

  // Kenarlar: aynı tablo çifti + kolon çiftleri tekilleştirilir; kesin kayıt öncelikli.
  const edgesByKey = new Map();
  const addEdge = (r, verified) => {
    if (!r?.from || !r?.to) return;
    if (r.targetMissing) return;
    if (String(r.from).toUpperCase() === String(r.to).toUpperCase()) return;
    const pairs = relPairs(r);
    if (!pairs.length) return;
    const from = String(r.from);
    const to = String(r.to);
    const key = `${from.toUpperCase()}|${pairs.map((p) => `${p.from}>${p.to}`.toUpperCase()).join('&')}|${to.toUpperCase()}`;
    if (!edgesByKey.has(key) || verified) {
      edgesByKey.set(key, { from, to, pairs, verified, hint: r.note || null });
    }
  };
  for (const r of relations) addEdge(r, true);
  for (const p of predictions) addEdge(p, false);

  const adjacency = new Map();
  for (const e of edgesByKey.values()) {
    const k = e.from.toUpperCase();
    if (!adjacency.has(k)) adjacency.set(k, []);
    adjacency.get(k).push(e);
    // Ters yön de gezilebilir; ON koşulu ters çevrilir.
    const revKey = e.to.toUpperCase();
    if (!adjacency.has(revKey)) adjacency.set(revKey, []);
    adjacency.get(revKey).push({
      from: e.to,
      to: e.from,
      pairs: e.pairs.map((p) => ({ from: p.to, to: p.from })),
      verified: e.verified,
      hint: e.hint,
    });
  }
  for (const list of adjacency.values()) {
    list.sort((a, b) => Number(b.verified) - Number(a.verified));
  }

  const nextAlias = aliasFactory();
  const centerKey = center.toUpperCase();
  const visited = new Set([centerKey]);
  const queue = [{ name: center, alias: 'a', d: 0 }];
  const activeJoins = [];
  const predictedJoins = [];
  const centerFilters = new Set();

  while (queue.length && activeJoins.length + predictedJoins.length < maxJoinsN) {
    const cur = queue.shift();
    if (cur.d >= maxDepth) continue;
    for (const e of adjacency.get(cur.name.toUpperCase()) || []) {
      const toKey = e.to.toUpperCase();
      if (visited.has(toKey)) continue;
      visited.add(toKey);

      const alias = nextAlias();
      const conditions = e.pairs.map(
        (p) => `${cur.alias}.${p.from} = ${alias}.${p.to}`,
      );
      const on = conditions.join('\n       AND ');
      const suffix = e.verified ? '' : '  -- tahmin';
      const text = `LEFT JOIN ${e.to} ${alias}\n       ON ${on}${suffix}`;
      const entry = { text, alias };
      if (e.verified || includePredictions) activeJoins.push(entry);
      else predictedJoins.push(entry);

      if (cur.alias === 'a') {
        for (const p of e.pairs) centerFilters.add(p.from);
      }
      if (e.verified || includePredictions) {
        queue.push({ name: e.to, alias, d: cur.d + 1 });
      }
    }
  }

  const joins = [...activeJoins, ...predictedJoins];
  const selected = ['       a.*', ...activeJoins.map((j) => `       ${j.alias}.*`)];

  const top = hasTop ? `TOP ${topN} ` : '';
  const verifiedCount = activeJoins.filter((j) => !j.text.includes('-- tahmin')).length;
  const predictionCount = predictedJoins.length + activeJoins.filter((j) => j.text.includes('-- tahmin')).length;
  const lines = [
    `-- databaseMCP — ${center} için otomatik SQL (AI kullanılmadı)`,
    `-- kesin ilişki: ${verifiedCount}, tahmin: ${predictionCount}`,
    `SELECT ${top}${selected[0].trim()}`,
    ...selected.slice(1).map((s) => `       ,${s.trim()}`),
    `FROM   ${center} a`,
  ];
  if (activeJoins.length) lines.push(...activeJoins.map((j) => j.text));
  if (predictedJoins.length) {
    lines.push('-- Aşağıdaki tahminler doğrulanmadı; kaldırarak çalıştırabilirsiniz:');
    for (const j of predictedJoins) {
      lines.push(...j.text.split('\n').map((l) => `-- ${l}`));
    }
  }
  lines.push('WHERE  1 = 1');
  for (const col of [...centerFilters].slice(0, 6)) {
    lines.push(`  -- a.${col} = '...'`);
  }

  return {
    sql: lines.join('\n'),
    joins: joins.length,
    predicted: predictionCount,
    tables: [center, ...[...visited].filter((k) => k !== centerKey)],
  };
}

/* ---------------- dinamik (kullanıcı tabloları + kriterleri) ---------------- */

const VALID_OPS = new Set(['=', '<>', '>', '<', '>=', '<=', 'LIKE', 'IN', 'IS NULL', 'IS NOT NULL']);

/** Literal değeri SQL string literaline çevirir (tek tırnak kaçışlı). */
function sqlLiteral(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** Tek kriteri WHERE koşuluna çevirir. */
function criterionSql(alias, col, op, value) {
  const o = String(op || '=').toUpperCase();
  if (o === 'IS NULL' || o === 'IS NOT NULL') return `${alias}.${col} ${o}`;
  if (o === 'IN') {
    const vals = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!vals.length) return null;
    return `${alias}.${col} IN (${vals.map(sqlLiteral).join(', ')})`;
  }
  if (value === undefined || value === null || String(value).trim() === '') return null;
  return `${alias}.${col} ${o} ${sqlLiteral(value)}`;
}

/**
 * Seçilen tabloları ilişki grafiğinde birbirine bağlayıp kriterlere göre SQL üretir.
 * Bağlanamayan tablolar `missing` içinde döner; ara tablolar join olarak eklenir.
 * @param {object} opts
 * @param {string[]} opts.tables seçilen tablolar (ilki merkez)
 * @param {Object<string,Array<{column:string,op?:string,value?:string}>>} [opts.criteria]
 * @param {Array<object>} [opts.relations] kesin ilişkiler
 * @param {Array<object>} [opts.predictions] tahminler
 * @param {Array<object>} [opts.manualRelations] kullanıcı tanımlı ilişkiler (kesin sayılır)
 * @param {boolean} [opts.includePredictions]
 * @param {number} [opts.limit]
 * @param {Object<string,string[]>} [opts.columnsByTable] tablo -> kolon adları
 * @param {Object<string,Array<{name:string,columns:string[]}>>} [opts.indexesByTable]
 * @returns {object}
 */
export function buildCustomSql({
  tables,
  criteria = {},
  relations = [],
  predictions = [],
  manualRelations = [],
  includePredictions = true,
  limit = 100,
  columnsByTable = {},
  indexesByTable = {},
} = {}) {
  const selected = [...new Set((tables || []).map((t) => String(t).trim()).filter(Boolean))];
  if (!selected.length) throw new Error('En az bir tablo seçin.');
  if (selected.length > 20) throw new Error('En fazla 20 tablo seçilebilir.');

  const colSet = (name) => new Set(
    (columnsByTable[name] || columnsByTable[String(name).toUpperCase()] || [])
      .map((c) => String(c).toUpperCase()),
  );

  // Grafik kenarları (yön bağımsız gezilebilir).
  const adjacency = new Map();
  const addAdj = (from, to, pairs, predicted) => {
    if (!from || !to || !pairs.length) return;
    if (String(from).toUpperCase() === String(to).toUpperCase()) return;
    const k = String(from).toUpperCase();
    if (!adjacency.has(k)) adjacency.set(k, []);
    adjacency.get(k).push({ to: String(to), pairs, predicted });
  };
  const feed = (list, predicted, forced = false) => {
    for (const r of list || []) {
      if (!r?.from || !r?.to) continue;
      if (!forced && r.targetMissing) continue;
      const pairs = relPairs(r);
      if (!pairs.length) continue;
      addAdj(r.from, r.to, pairs, predicted);
      addAdj(r.to, r.from, pairs.map((p) => ({ from: p.to, to: p.from })), predicted);
    }
  };
  feed(relations, false);
  feed(manualRelations, false, true);
  if (includePredictions) feed(predictions, true);
  for (const list of adjacency.values()) {
    list.sort((a, b) => Number(a.predicted) - Number(b.predicted));
  }

  // En kısa yolu bulur (BFS) — başlangıç kümesinden hedefe.
  function findPath(sources, target) {
    const prev = new Map();
    const q = [];
    for (const s of sources) {
      prev.set(s.toUpperCase(), null);
      q.push(s);
    }
    while (q.length) {
      const cur = q.shift();
      if (cur.toUpperCase() === target.toUpperCase()) break;
      for (const e of adjacency.get(cur.toUpperCase()) || []) {
        const tk = e.to.toUpperCase();
        if (prev.has(tk)) continue;
        prev.set(tk, { from: cur, edge: e });
        q.push(e.to);
      }
    }
    if (!prev.has(target.toUpperCase())) return null;
    const path = [];
    let node = target;
    while (prev.get(node.toUpperCase())) {
      const step = prev.get(node.toUpperCase());
      path.unshift({ from: step.from, to: node, pairs: step.edge.pairs, predicted: step.edge.predicted });
      node = step.from;
    }
    return path;
  }

  const nextAlias = aliasFactory();
  const aliasByTable = new Map(); // UPPER -> {name, alias, selected}
  const seed = selected[0];
  aliasByTable.set(seed.toUpperCase(), { name: seed, alias: 'a', selected: true });
  const joins = [];
  const intermediates = [];
  const missing = [];
  let predictedCount = 0;
  let orgoidAuto = 0;

  for (const target of selected.slice(1)) {
    const sources = [...aliasByTable.values()].map((v) => v.name);
    const path = findPath(sources, target);
    if (!path || !path.length) {
      missing.push(target);
      continue;
    }
    for (const step of path) {
      const fromKey = step.from.toUpperCase();
      const toKey = step.to.toUpperCase();
      if (aliasByTable.has(toKey)) continue;
      const alias = nextAlias();
      const isSelected = selected.some((t) => t.toUpperCase() === toKey);
      aliasByTable.set(toKey, { name: step.to, alias, selected: isSelected });
      if (!isSelected) intermediates.push(step.to);

      const conds = step.pairs.map((p) => `${aliasByTable.get(fromKey).alias}.${p.from} = ${alias}.${p.to}`);
      // Ortak ORGOID kolonu varsa org eşitliğini ekle (bu sistemde bölüm bazlı).
      const fromCols = colSet(step.from);
      const toCols = colSet(step.to);
      const hasOrgPair = step.pairs.some((p) => p.from.toUpperCase() === 'ORGOID' || p.to.toUpperCase() === 'ORGOID');
      if (!hasOrgPair && fromCols.has('ORGOID') && toCols.has('ORGOID')) {
        conds.push(`${aliasByTable.get(fromKey).alias}.ORGOID = ${alias}.ORGOID`);
        orgoidAuto += 1;
      }
      if (step.predicted) predictedCount += 1;
      const note = step.predicted ? '  -- tahmin' : (!isSelected ? '  -- ara tablo' : '');
      joins.push(
        `LEFT JOIN ${step.to} ${alias}\n       ON ${conds.join('\n       AND ')}${note}`,
      );
    }
  }

  const warnings = [];
  for (const m of missing) {
    warnings.push(`Bağlantı kurulamadı: ${m} — grafikte yol bulunamadı, elle ilişki tanımlayın.`);
  }

  // WHERE kriterleri (yalnız bağlı tablolar için).
  const whereLines = [];
  const indexHints = [];
  const crit = criteria || {};
  for (const [tableName, aliasInfo] of aliasByTable) {
    if (!aliasInfo.selected) continue;
    const rows = crit[aliasInfo.name] || crit[tableName] || [];
    const validCols = colSet(aliasInfo.name);
    for (const c of rows || []) {
      const col = String(c?.column || '').trim();
      if (!col) continue;
      if (validCols.size && !validCols.has(col.toUpperCase())) {
        warnings.push(`Bilinmeyen kolon atlandı: ${aliasInfo.name}.${col}`);
        continue;
      }
      const op = String(c?.op || '=').toUpperCase();
      if (!VALID_OPS.has(op)) {
        warnings.push(`Geçersiz operatör atlandı: ${aliasInfo.name}.${col} ${op}`);
        continue;
      }
      const sql = criterionSql(aliasInfo.alias, col, op, c?.value);
      if (!sql) continue;
      whereLines.push(sql);
      const idxs = indexesByTable[aliasInfo.name] || indexesByTable[tableName] || [];
      for (const idx of idxs) {
        const cols = (idx.columns || []).map((x) => String(x).toUpperCase());
        if (cols.includes(col.toUpperCase())) {
          indexHints.push(
            `-- indeks ipucu: ${aliasInfo.name}.${col} -> ${idx.name} (${(idx.columns || []).join(', ')})`,
          );
        }
      }
    }
  }

  const connectedSelected = selected.filter((t) => aliasByTable.has(t.toUpperCase()) && !missing.includes(t));
  const orderedAliases = [...aliasByTable.values()];
  const topN = Number(limit);
  const top = Number.isFinite(topN) && topN > 0 ? `TOP ${topN} ` : '';

  const lines = [
    `-- databaseMCP — dinamik SQL (AI kullanılmadı)`,
    `-- merkez: ${seed}, tablolar: ${connectedSelected.join(', ')}${intermediates.length ? `, ara: ${intermediates.join(', ')}` : ''}`,
    `-- join: ${joins.length} (tahmin: ${predictedCount})${orgoidAuto ? `, otomatik ORGOID eşitliği: ${orgoidAuto}` : ''}`,
  ];
  for (const w of warnings) lines.push(`-- UYARI: ${w}`);
  lines.push(`SELECT ${top}${orderedAliases.map((v) => `${v.alias}.*`).join('\n       ,')}`);
  lines.push(`FROM   ${seed} a`);
  lines.push(...joins);
  if (indexHints.length) lines.push(...indexHints);
  lines.push('WHERE  1 = 1');
  for (const wl of whereLines) lines.push(`  AND ${wl}`);

  return {
    sql: lines.join('\n'),
    joins: joins.length,
    predicted: predictedCount,
    tables: connectedSelected,
    intermediates,
    missing,
    warnings,
    aliasByTable: Object.fromEntries(
      [...aliasByTable.entries()].map(([k, v]) => [v.name, v.alias]),
    ),
  };
}
