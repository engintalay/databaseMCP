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
  joinType = 'left',
  columnsByTable = {},
} = {}) {
  const joinKw = String(joinType).toLowerCase() === 'inner' ? 'INNER JOIN' : 'LEFT OUTER JOIN';
  const knownCols = (name) => new Set(
    (columnsByTable[name] || columnsByTable[String(name).toUpperCase()] || [])
      .map((c) => String(c?.name || c).toUpperCase()),
  );
  const center = String(table || '').trim();
  if (!center) throw new Error('Merkez tablo (table) gerekli.');

  const maxDepth = Math.min(Math.max(Number(depth) || 1, 1), 3);
  const maxJoinsN = Math.min(Math.max(Number(maxJoins) || 5, 1), 30);
  const topN = Number(limit);
  const hasTop = Number.isFinite(topN) && topN > 0;

  // Kenarlar: aynı tablo çifti + kolon çiftleri tekilleştirilir; kesin kayıt öncelikli.
  // Kolon doğrulaması: tabloda olmayan kolon çiftleri atılır (ilişki kalmazsa kenar hiç eklenmez).
  const droppedPairs = [];
  const edgesByKey = new Map();
  const addEdge = (r, verified) => {
    if (!r?.from || !r?.to) return;
    if (r.targetMissing) return;
    if (String(r.from).toUpperCase() === String(r.to).toUpperCase()) return;
    let pairs = relPairs(r);
    if (!pairs.length) return;
    const from = String(r.from);
    const to = String(r.to);
    const fc = knownCols(from);
    const tc = knownCols(to);
    if (fc.size && tc.size) {
      const ok = pairs.filter((p) => fc.has(String(p.from).toUpperCase()) && tc.has(String(p.to).toUpperCase()));
      for (const p of pairs) {
        if (!ok.includes(p)) droppedPairs.push(`${from}.${p.from} -> ${to}.${p.to}`);
      }
      pairs = ok;
      if (!pairs.length) return;
    }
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
      const text = `${joinKw} ${e.to} ${alias}\n       ON ${on}${suffix}`;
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
    droppedPairs: [...new Set(droppedPairs)],
    tables: [center, ...[...visited].filter((k) => k !== centerKey)],
  };
}

/* ---------------- query plan analizi + çözüm önerileri ---------------- */

/** SQL'deki tablo takma adlarını çıkarır: {ALIAS: 'TABLO'}. */
export function parseSqlAliases(sql) {
  const aliases = new Map();
  // Nitelikli ad: `TABLO`, `Sahip.TABLO`, `VT..TABLO` (Sybase) desteklenir.
  const re = /\b(?:from|join)\s+((?:\[[^\]]+\]|[A-Za-z_][\w$#]*)(?:\.(?:\[[^\]]+\]|[A-Za-z_][\w$#]*)?)*)(?:\s+(?:as\s+)?(\[[^\]]+\]|[A-Za-z_][\w$#]*))?/gi;
  let m;
  const KW = new Set(['on', 'where', 'left', 'right', 'inner', 'join', 'group', 'order']);
  const cleanSeg = (s) => String(s).replace(/^\[|\]$/g, '');
  while ((m = re.exec(String(sql || '')))) {
    const segments = m[1].split('.').filter((s) => s.length > 0);
    const table = cleanSeg(segments[segments.length - 1] || m[1]);
    let alias = m[2] ? cleanSeg(m[2]) : null;
    if (alias && KW.has(alias.toLowerCase())) alias = null;
    aliases.set((alias || table).toUpperCase(), table);
    aliases.set(table.toUpperCase(), table);
  }
  return aliases;
}

/** WHERE bölümündeki alias.kolon kullanımlarını tablo adına göre toplar. */
function whereColumnsByTable(sql, aliases) {
  const out = new Map();
  const wm = /\bwhere\b([\s\S]*)$/i.exec(String(sql || ''));
  const text = wm ? wm[1] : String(sql || '');
  const re = /\b([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)/g;
  let m;
  while ((m = re.exec(text))) {
    const table = aliases.get(m[1].toUpperCase());
    if (!table) continue;
    const k = table.toUpperCase();
    if (!out.has(k)) out.set(k, []);
    if (!out.get(k).includes(m[2])) out.get(k).push(m[2]);
  }
  return out;
}

/**
 * Sybase SHOWPLAN metnini analiz eder: tablo taraması vs indeks erişimi.
 * @param {string} plan
 * @param {string} sql
 * @param {Object<string,{rowCount?:number,columns?:string[],indexes?:Array<{name:string,columns:string[]}>}>} metaByTable
 * @returns {{ok:boolean, findings:Array<{level:string,table:string,message:string,suggestion?:string}>}}
 */
export function analyzeSybasePlan(plan, sql, metaByTable = {}) {
  const findings = [];
  const text = String(plan || '');
  if (!text.trim()) {
    return {
      ok: false,
      findings: [{ level: 'error', table: '', message: 'Plan metni alınamadı (SHOWPLAN boş döndü).', suggestion: 'Sorgunun sözdizimini ve tablo adlarını kontrol edin; köprü mesajları iletemiyorsa plan alınamaz.' }],
    };
  }
  const aliases = parseSqlAliases(sql);
  const whereCols = whereColumnsByTable(sql, aliases);
  // İndeks önerisi için JOIN kolonları da dahil (yalnız WHERE değil).
  const joinCols = new Map();
  {
    const reAll = /\b([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)/g;
    let mm;
    while ((mm = reAll.exec(String(sql || '')))) {
      const t = aliases.get(mm[1].toUpperCase());
      if (!t) continue;
      const k = t.toUpperCase();
      if (!joinCols.has(k)) joinCols.set(k, []);
      if (!joinCols.get(k).includes(mm[2])) joinCols.get(k).push(mm[2]);
    }
  }
  const metaOf = (t) => metaByTable[t] || metaByTable[String(t).toUpperCase()] || {};

  // Plan satırlarındaki girinti karakterlerini ayıkla: "FROM TABLE\n  TABLO".
  const cleaned = text
    .split('\n')
    .map((l) => l.replace(/^[\s|]+/, ''))
    .join('\n');
  const re = /FROM TABLE\s*\n\s*([A-Za-z_][\w$#]*)/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(cleaned))) {
    const table = m[1];
    if (/worktable/i.test(table)) continue;
    const key = table.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const seg = cleaned.slice(m.index, m.index + 600);
    const meta = metaOf(table);
    const isScan = /Table Scan/i.test(seg);
    const idxMatch = /Using index\s*'([^']+)'/i.exec(seg) || /Using index\s+([A-Za-z_][\w$#]*)/i.exec(seg);
    const isIndex = Boolean(idxMatch) || /Index Scan|SEARCH ARGUMENT/i.test(seg);
    if (isIndex) {
      findings.push({
        level: 'ok', table,
        message: `${table}: indeks erişimi${idxMatch ? ` (${idxMatch[1]})` : ''}.`,
      });
    } else if (isScan) {
      const cols = whereCols.get(key) || [];
      const idxCols = [...new Set([...cols, ...(joinCols.get(key) || [])])].slice(0, 3);
      const hasOrg = (meta.columns || []).some((c) => String(c).toUpperCase() === 'ORGOID');
      const orgFiltered = cols.some((c) => c.toUpperCase() === 'ORGOID');
      const parts = [];
      if (idxCols.length) {
        const ixName = `ix_${table.toLowerCase()}_${idxCols.join('_').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24)}`;
        parts.push(`CREATE INDEX ${ixName} ON ${table} (${idxCols.join(', ')})`);
      }
      if (hasOrg && !orgFiltered) parts.push(`WHERE'e ${table}.ORGOID filtresi ekleyin`);
      if (!idxCols.length) parts.push('kriter kolonlarına indeks oluşturulabilir');
      const rc = meta.rowCount ? ` (${Number(meta.rowCount).toLocaleString('tr-TR')} satır)` : '';
      findings.push({
        level: 'warn', table,
        message: `${table}${rc}: tam tarama (Table Scan) — indeks kullanılmıyor.`,
        suggestion: parts.join('; ') || undefined,
      });
    } else {
      findings.push({ level: 'warn', table, message: `${table}: erişim türü planda belirlenemedi.` });
    }
  }
  // JOIN kardinalitesi / çoklama riski: tahmini satır sayıları + tekil indeksler.
  const isUniqueCol = (table, col) => {
    const meta = metaOf(table);
    const cu = String(col).toUpperCase();
    return (meta.indexes || []).some((ix) => {
      const cols = (ix.columns || []).map((c) => String(c).toUpperCase());
      return ix.unique && cols.length === 1 && cols[0] === cu;
    });
  };
  const hasIndexCol = (table, col) => {
    const meta = metaOf(table);
    const cu = String(col).toUpperCase();
    return (meta.indexes || []).some((ix) => (ix.columns || []).some((c) => String(c).toUpperCase() === cu));
  };
  const fmtRc = (n) => (n == null ? '?' : Number(n).toLocaleString('tr-TR'));
  const seenJoin = new Set();
  {
    const reJ = /\b([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)\s*(?:=|\*=)\s*([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)/g;
    let jm;
    while ((jm = reJ.exec(String(sql || '')))) {
      const t1 = aliases.get(jm[1].toUpperCase());
      const t2 = aliases.get(jm[3].toUpperCase());
      if (!t1 || !t2 || t1.toUpperCase() === t2.toUpperCase()) continue;
      const c1 = jm[2];
      const c2 = jm[4];
      const key = [t1, c1, t2, c2].map((s) => String(s).toUpperCase()).sort().join('|');
      if (seenJoin.has(key)) continue;
      seenJoin.add(key);
      const u1 = isUniqueCol(t1, c1);
      const u2 = isUniqueCol(t2, c2);
      const rcTxt = ` (tahmini ${t1}=${fmtRc(metaOf(t1).rowCount)}, ${t2}=${fmtRc(metaOf(t2).rowCount)} satır)`;
      if (!u1 && !u2) {
        findings.push({
          level: 'warn', table: t1,
          message: `Çoklama riski: ${t1}.${c1} = ${t2}.${c2} — iki kolon da tekil değil (N:N)${rcTxt}.`,
          suggestion: 'Sonuç satırları çoklanabilir; DISTINCT veya daha seçici join/WHERE filtresi ekleyin.',
        });
      } else {
        findings.push({
          level: 'ok', table: t1,
          message: `Join ${t1}.${c1} = ${t2}.${c2}: ${u1 ? t1 : t2} tarafı tekil (çoklama beklenmez)${rcTxt}.`,
        });
      }
      if (!hasIndexCol(t1, c1)) {
        findings.push({
          level: 'warn', table: t1,
          message: `${t1}.${c1} join kolonunda indeks yok.`,
          suggestion: `CREATE INDEX ix_${t1.toLowerCase()}_${String(c1).toLowerCase()} ON ${t1} (${c1})`,
        });
      }
      if (!hasIndexCol(t2, c2)) {
        findings.push({
          level: 'warn', table: t2,
          message: `${t2}.${c2} join kolonunda indeks yok.`,
          suggestion: `CREATE INDEX ix_${t2.toLowerCase()}_${String(c2).toLowerCase()} ON ${t2} (${c2})`,
        });
      }
    }
  }
  if (!findings.length) {
    findings.push({ level: 'warn', table: '', message: 'Planda tablo erişimi bulunamadı.', suggestion: 'Sorgu yalnızca sabit değerler içeriyor olabilir; FROM/JOIN tablolarını kontrol edin.' });
  }
  return { ok: findings.every((f) => f.level !== 'warn' && f.level !== 'error'), findings };
}

/**
 * PostgreSQL EXPLAIN metnini analiz eder (Seq Scan tespiti).
 * @param {string} planText
 * @param {string} sql
 * @param {object} metaByTable
 */
export function analyzePgPlan(planText, sql, metaByTable = {}) {
  const findings = [];
  const text = String(planText || '');
  const re = /Seq Scan on ([A-Za-z_][\w$#]*)/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(text))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    findings.push({
      level: 'warn', table: m[1],
      message: `${m[1]}: Seq Scan (tam tarama).`,
      suggestion: `Kriter kolonları için indeks oluşturun: CREATE INDEX ON ${m[1]} (kolonlar)`,
    });
  }
  if (!findings.length && text.trim()) {
    findings.push({ level: 'ok', table: '', message: 'Sıralı tarama (Seq Scan) yok; plan indeks/join odaklı görünüyor.' });
  }
  return { ok: findings.every((f) => f.level === 'ok'), findings };
}

/** Plan/sorgu hatası için duruma göre çözüm önerisi üretir. */
export function suggestForError(errMsg, sql, metaByTable = {}) {
  const msg = String(errMsg || '');
  const aliases = parseSqlAliases(sql);
  const tableNames = [...new Set([...aliases.values()])];
  if (/Incorrect syntax/i.test(msg)) {
    return `Sözdizimi hatası: ${msg} —generated SQL'de virgül/parantez ve Sybase'de ';' kullanılmadığını kontrol edin.`;
  }
  if (/Invalid object name|object .* not found|does not exist/i.test(msg) && /relation|table|object/i.test(msg)) {
    return `Tablo bulunamadı (${tableNames.join(', ') || '?'}): VT seçimini ve tablo adını (ARC_ öneki canlıda yok) kontrol edin.`;
  }
  if (/Invalid column name|column .* (does not exist|not found)|Unknown column/i.test(msg)) {
    return 'Kolon bulunamadı: kriter kolonlarının seçili tabloda var olduğunu tablo detayından kontrol edin.';
  }
  if (/Ambiguous|ambiguous/i.test(msg)) {
    return 'Belirsiz kolon: aynı kolon birden çok tabloda var; kolonları alias ile niteleyin (örn. a.ORGOID).';
  }
  if (/Permission|not authorized|denied/i.test(msg)) {
    return 'Yetki hatası: bağlantı kullanıcısının tabloya SELECT yetkisi yok.';
  }
  if (/timeout|timed out|zaman aşımı/i.test(msg)) {
    return 'Zaman aşımı: sorguyu daraltın (TOP + ORGOID/kriter filtresi), indeksli kolonlarda filtreleyin.';
  }
  return `Hata: ${msg} — tablo/VT seçimini ve kriter kolonlarını kontrol edin.`;
}

const VALID_OPS = new Set(['=', '<>', '>', '<', '>=', '<=', 'LIKE', 'IN', 'IS NULL', 'IS NOT NULL']);

/** Tip metninden baz tipi alır: "numeric(38,38)" -> "numeric". */
function baseType(t) {
  return String(t || '').toLowerCase().split('(')[0].trim();
}

const NUMERIC_TYPES = new Set([
  'int', 'integer', 'smallint', 'tinyint', 'bigint', 'numeric', 'decimal',
  'float', 'double', 'real', 'money', 'smallmoney', 'bit',
]);

const NUMERIC_RE = /^-?\d+(\.\d+)?$/;

/** Değerin sayısal kolona uygun olup olmadığını söyler. */
function isNumericValue(v) {
  return NUMERIC_RE.test(String(v).trim());
}

/** Literal değeri SQL string literaline çevirir (tek tırnak kaçışlı). */
function sqlLiteral(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

/**
 * Kolon tipine göre literal biçimlendirir: sayısal tipler tırnaksız,
 * diğerleri (char/varchar/datetime/...) tırnaklı.
 */
function formatLiteral(v, typeBase) {
  const s = String(v).trim();
  if (NUMERIC_TYPES.has(typeBase) && isNumericValue(s)) return s;
  return sqlLiteral(s);
}

/** Tek kriteri WHERE koşuluna çevirir. */
function criterionSql(alias, col, op, value, typeBase = '') {
  const o = String(op || '=').toUpperCase();
  if (o === 'IS NULL' || o === 'IS NOT NULL') return `${alias}.${col} ${o}`;
  if (o === 'IN') {
    const vals = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!vals.length) return null;
    return `${alias}.${col} IN (${vals.map((v) => formatLiteral(v, typeBase)).join(', ')})`;
  }
  if (value === undefined || value === null || String(value).trim() === '') return null;
  if (o === 'LIKE') return `${alias}.${col} LIKE ${sqlLiteral(value)}`;
  return `${alias}.${col} ${o} ${formatLiteral(value, typeBase)}`;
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
  typesByTable = {},
  joinType = 'left',
  joinTypesByTable = {},
} = {}) {
  const globalJoinKw = String(joinType).toLowerCase() === 'inner' ? 'INNER JOIN' : 'LEFT OUTER JOIN';
  const kwFor = (table) => {
    const t = joinTypesByTable?.[table] || joinTypesByTable?.[String(table).toUpperCase()];
    if (t) return String(t).toLowerCase() === 'inner' ? 'INNER JOIN' : 'LEFT OUTER JOIN';
    return globalJoinKw;
  };
  const selected = [...new Set((tables || []).map((t) => String(t).trim()).filter(Boolean))];
  if (!selected.length) throw new Error('En az bir tablo seçin.');
  if (selected.length > 20) throw new Error('En fazla 20 tablo seçilebilir.');

  const colSet = (name) => new Set(
    (columnsByTable[name] || columnsByTable[String(name).toUpperCase()] || [])
      .map((c) => String(c?.name || c).toUpperCase()),
  );

  const colType = (table, col) => {
    const m = typesByTable?.[table] || typesByTable?.[String(table).toUpperCase()] || {};
    return baseType(m[String(col).toUpperCase()] || '');
  };

  // Grafik kenarları (yön bağımsız gezilebilir).
  const droppedPairs = [];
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
      // Kolon doğrulaması: iki ucu da bilinen tablolarda, tabloda olmayan
      // kolonları içeren çiftler atılır; çift kalmazsa ilişki hiç eklenmez.
      const fc = colSet(r.from);
      const tc = colSet(r.to);
      let usePairs = pairs;
      if (fc.size && tc.size) {
        usePairs = pairs.filter((p) => fc.has(String(p.from).toUpperCase()) && tc.has(String(p.to).toUpperCase()));
        for (const p of pairs) {
          if (!usePairs.includes(p)) {
            droppedPairs.push(`${r.from}.${p.from} -> ${r.to}.${p.to}`);
          }
        }
        if (!usePairs.length) continue;
      }
      addAdj(r.from, r.to, usePairs, predicted);
      addAdj(r.to, r.from, usePairs.map((p) => ({ from: p.to, to: p.from })), predicted);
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
  let innerCount = 0;
  let leftCount = 0;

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
      const kw = kwFor(step.to);
      if (kw === 'INNER JOIN') innerCount += 1; else leftCount += 1;
      joins.push(
        `${kw} ${step.to} ${alias}\n       ON ${conds.join('\n       AND ')}${note}`,
      );
    }
  }

  const warnings = [];
  // Uyarıları yalnızca seçili/bağlı tabloları içeren atlamalarla sınırla (gürültüyü azalt).
  const relevantUpper = new Set([
    ...selected.map((t) => t.toUpperCase()),
    ...aliasByTable.keys(),
  ]);
  for (const d of [...new Set(droppedPairs)]) {
    const [left, right] = d.split(' -> ');
    const ft = String(left || '').split('.')[0];
    const tt = String(right || '').split('.')[0];
    if (relevantUpper.has(ft.toUpperCase()) || relevantUpper.has(tt.toUpperCase())) {
      warnings.push(`Tabloda olmayan kolon atlandı: ${d}`);
    }
  }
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
      const typeBase = colType(aliasInfo.name, col);
      // Sayısal kolonda geçersiz değer uyarıyla atlanır (SQL hatası üretmez).
      if (NUMERIC_TYPES.has(typeBase) && op !== 'IS NULL' && op !== 'IS NOT NULL' && op !== 'LIKE') {
        const rawVals = op === 'IN'
          ? String(c?.value || '').split(',').map((s) => s.trim()).filter(Boolean)
          : [c?.value];
        const bad = rawVals.find((v) => v !== undefined && v !== null && String(v).trim() !== '' && !isNumericValue(v));
        if (bad !== undefined) {
          warnings.push(`Sayısal kolon ${aliasInfo.name}.${col} (${typeBase}) için geçersiz değer atlandı: '${bad}'`);
          continue;
        }
      }
      const sql = criterionSql(aliasInfo.alias, col, op, c?.value, typeBase);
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
    `-- join: ${joins.length} (tahmin: ${predictedCount}, INNER: ${innerCount}, LEFT OUTER: ${leftCount})${orgoidAuto ? `, otomatik ORGOID eşitliği: ${orgoidAuto}` : ''}`,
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
    joinInner: innerCount,
    joinLeft: leftCount,
    tables: connectedSelected,
    intermediates,
    missing,
    warnings,
    droppedPairs: [...new Set(droppedPairs)],
    aliasByTable: Object.fromEntries(
      [...aliasByTable.entries()].map(([k, v]) => [v.name, v.alias]),
    ),
  };
}
