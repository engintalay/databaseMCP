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
