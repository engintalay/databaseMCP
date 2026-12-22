/**
 * databaseMCP — şema (metadata) katmanı.
 *
 * Web arayüzünün "tablolar / kolonlar / ilişkiler" ekranını besler.
 *
 * İki kaynak birleştirilir:
 *   1. CANLI metadata — veritabanından okunur (sysobjects, syscolumns,
 *      sysindexes / information_schema, pg_catalog).
 *   2. EL İLE TANIMLI şema — ~/.config/databaseMCP/schema.yaml.
 *      Açıklamalar, birincil anahtarlar ve DOĞRULANMIŞ ilişkiler buradan gelir.
 *
 * Kural: ilişkiler yalnızca schema.yaml'dan "kesin" kabul edilir. Sütun
 * adından çıkarılan eşleşmeler yalnızca "tahmin" olarak gösterilir; hiçbir
 * işlem/gezinme bunlara dayanmaz.
 *
 * Sybase'de her sorgu bir Java süreci açar (~100-200 ms). Bu yüzden sonuçlar
 * TTL'li bellekte önbelleklenir.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadConfig, resolveConnection } from '../config.mjs';

// js-yaml 5.x CJS'tir; ESM'de named export sunmaz.
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

/** Önbellek ömrü (ms). */
const CACHE_TTL_MS = Number(process.env.DATABASEMCP_SCHEMA_TTL_MS) || 5 * 60 * 1000;

/** Örnek veri satır sayısı. */
const SAMPLE_LIMIT = 20;

/** `${connection}::${database}` -> { at, data } */
const tableCache = new Map();
/** `${connection}::${database}::${table}` -> { at, data } */
const detailCache = new Map();
/** `${conn.id}::${database}` -> SybaseManager (her VT için ayrı havuz) */
const managerCache = new Map();

/** schema.yaml yolu (global). */
export function schemaYamlPath() {
  return path.join(os.homedir(), '.config', 'databaseMCP', 'schema.yaml');
}

let yamlCache = { mtimeMs: 0, data: null };

/**
 * schema.yaml'ı okur (mtime değişmedikçe önbellekten).
 * Dosya yoksa boş yapı döndürür.
 * @returns {{version?:number, common_primary_key?:string[], business_keys?:object, databases?:object}}
 */
export function loadSchemaYaml() {
  const p = schemaYamlPath();
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return { databases: {} };
  }
  if (yamlCache.data && yamlCache.mtimeMs === st.mtimeMs) return yamlCache.data;

  try {
    const data = yaml.load(fs.readFileSync(p, 'utf8')) || {};
    yamlCache = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch (e) {
    return { databases: {}, error: `schema.yaml okunamadı: ${e.message}` };
  }
}

/**
 * schema.yaml önbelleğini geçersiz kılar (dosya yazıldıktan sonra).
 */
export function invalidateSchemaYaml() {
  yamlCache = { mtimeMs: 0, data: null };
}

/**
 * Bağlantı için schema.yaml'daki tanımı döndürür.
 * @param {string} connectionName
 * @param {object} conn config bağlantısı
 */
export function yamlForConnection(connectionName, conn) {
  const doc = loadSchemaYaml();
  const dbs = doc.databases || {};
  for (const [env, db] of Object.entries(dbs)) {
    if (!db) continue;
    if (db.connection === connectionName) return { env, db, doc };
  }
  // İsim eşleşmezse ortama göre dene.
  if (conn?.environment && dbs[conn.environment]) {
    return { env: conn.environment, db: dbs[conn.environment], doc };
  }
  return { env: null, db: null, doc };
}

/** SQL string literal'i kaçırır. */
function sqlStr(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** Sybase tip adını okunur biçime çevirir. */
function formatType(typeName, length, prec, scale) {
  const t = String(typeName || '').trim().toLowerCase();
  if (['char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary'].includes(t)) {
    return `${t}(${length})`;
  }
  if (['numeric', 'decimal'].includes(t)) {
    return `${t}(${prec},${scale})`;
  }
  return t;
}

/** Sybase bağlantısı için SybaseManager üretir (VT'ye özel, önbellekli). */
async function sybaseManager(conn, database) {
  const { SybaseManager } = await import('../mcp/db/sybase.mjs');
  const dbname = database || conn.dbname;
  const key = `${conn.id}::${dbname || ''}`;
  let manager = managerCache.get(key);
  if (!manager) {
    manager = new SybaseManager([{ ...conn, dbname, name: conn.id }]);
    managerCache.set(key, manager);
  }
  return manager;
}

/**
 * Sybase: sunucudaki veritabanları.
 * @param {object} conn
 */
async function sybaseDatabases(conn) {
  const db = await sybaseManager(conn, 'master');
  const r = await db.query(
    conn.id,
    `SELECT name, dbid FROM master..sysdatabases ORDER BY name`,
    0,
  );
  const system = new Set(['master', 'model', 'tempdb', 'sybsystemdb', 'sybsystemprocs']);
  return r.rows.map((row) => {
    const name = String(row.name).trim();
    return { name, system: system.has(name) };
  });
}

/**
 * PostgreSQL: sunucudaki veritabanları.
 * @param {object} conn
 */
async function pgDatabases(conn) {
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query(
      `SELECT datname FROM pg_database WHERE datallowconn ORDER BY datname`,
    );
    return rows.map((r) => ({ name: r.datname, system: r.datname === 'postgres' }));
  });
}

/**
 * Bağlantının gerçekten hangi VT'de olduğunu döndürür.
 * @param {object} conn
 * @param {string} [database]
 */
async function currentDatabase(conn, database) {
  if (conn.type === 'sybase') {
    const db = await sybaseManager(conn, database);
    const r = await db.query(conn.id, 'SELECT db_name() AS db', 0);
    return r.rows[0] ? String(r.rows[0].db).trim() : null;
  }
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query('SELECT current_database() AS db');
    return rows[0]?.db || null;
  });
}

/**
 * Bağlantı için veritabanı listesi.
 * @param {string} connectionName
 */
export async function listDatabases(connectionName) {
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);

  const databases = conn.type === 'sybase'
    ? await sybaseDatabases(conn)
    : await pgDatabases(conn);

  const configured = conn.dbname || null;
  const current = await currentDatabase(conn, null).catch(() => null);

  return {
    connection: connectionName,
    type: conn.type,
    configured,
    configuredExists: configured ? databases.some((d) => d.name === configured) : null,
    current,
    databases,
  };
}

/** Satır sayısı isteniyor mu? (varsayılan: hayır) */
export function wantsRowCounts(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * Sybase: tablo ve view listesi.
 *
 * Satır sayısı varsayılan olarak ÇEKİLMEZ (`rowCount: null`) — milyarlarca
 * satırlı tablolarda bile şema listeleme hızlı kalsın diye `COUNT(*)` gibi
 * tarama sorguları çalıştırılmaz. Açıkça istenirse (`includeRowCounts`)
 * istatistik tek sorguda katalogdan (`systabstats.rowcnt`, sp_spaceused ile
 * aynı istatistiği okur) alınır; tarama yapılmaz.
 * @param {object} conn
 * @param {string} [database]
 * @param {{includeRowCounts?: *}} [opts]
 */
async function sybaseTables(conn, database, opts = {}) {
  const includeRowCounts = wantsRowCounts(opts.includeRowCounts);
  const db = await sybaseManager(conn, database);
  const objects = await db.query(
    conn.id,
    `SELECT id, name, type FROM sysobjects
      WHERE type IN (char(85), char(86))
      ORDER BY name`,
    0,
  );

  let rowById = null;
  if (includeRowCounts) {
    // ASE 16'da sysindexes.rows yok; satır sayısı systabstats.rowcnt'tedir.
    // İstatistikler güncel değilse 0 dönebilir; bu durumda null gösterilir.
    const counts = await db.query(
      conn.id,
      `SELECT id, rowcnt FROM systabstats WHERE indid = 0`,
      0,
    );
    rowById = new Map(
      counts.rows.map((r) => [Number(r.id), Number(r.rowcnt) > 0 ? Number(r.rowcnt) : null]),
    );
  }

  return objects.rows.map((r) => ({
    name: String(r.name).trim(),
    type: String(r.type).trim() === 'V' ? 'view' : 'table',
    rowCount: rowById ? (rowById.get(Number(r.id)) ?? null) : null,
    rowCountSource: rowById ? 'systabstats.rowcnt (tahmini)' : null,
  }));
}

/**
 * Sybase: tek tablonun kolonları, indeksleri ve örnek satırları.
 * @param {object} conn
 * @param {string} table
 */
async function sybaseTableDetail(conn, table, database) {
  const db = await sybaseManager(conn, database);
  const objId = `OBJECT_ID(${sqlStr(table)})`;

  // sp_columns tip adını/nullable'ı doğru verir (systypes join'i bazı
  // usertype'larda satırı düşürüyor). Kimlik (identity) bilgisi syscolumns'tan.
  const cols = await db.query(conn.id, `sp_columns ${sqlStr(table)}`, 0);
  const meta = await db.query(
    conn.id,
    `SELECT c.colid, c.status FROM syscolumns c WHERE c.id = ${objId} ORDER BY c.colid`,
    0,
  );
  const statusByCol = new Map(meta.rows.map((r) => [Number(r.colid), Number(r.status) || 0]));

  const idx = await db.query(
    conn.id,
    `SELECT i.indid, i.name, i.keycnt, i.status
       FROM sysindexes i
      WHERE i.id = ${objId} AND i.indid > 0
      ORDER BY i.indid`,
    0,
  );

  // sp_helpindex indeksin kapsadığı kolonları (index_keys) ve
  // clustered/unique açıklamasını hazır verir. İndekssiz tabloda hata verebilir.
  let helpIndex = [];
  try {
    const h = await db.query(conn.id, `sp_helpindex ${sqlStr(table)}`, 0);
    helpIndex = h.rows;
  } catch {
    /* indeks yok / sp_helpindex başarısız: sysindexes bilgisiyle devam */
  }
  const helpByName = new Map(
    helpIndex.map((h) => [String(h.index_name || '').trim(), h]),
  );

  const indexes = idx.rows.map((i) => {
    const name = String(i.name || '').trim();
    const h = helpByName.get(name);
    const desc = String(h?.index_description || '').toLowerCase();
    const keys = String(h?.index_keys || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      name,
      indid: Number(i.indid),
      keyCount: Number(i.keycnt) || keys.length,
      unique: desc ? desc.includes('unique') : (Number(i.status) & 2) !== 0,
      clustered: desc ? /(^|,\s*)clustered/.test(desc) : Number(i.indid) === 1,
      columns: keys,
    };
  });

  const columnDefs = cols.rows.map((c) => {
    const colid = Number(c.colid);
    const status = statusByCol.get(colid) || 0;
    return {
      name: String(c.column_name).trim(),
      type: formatType(c.type_name, c.length, c.precision, c.scale),
      nullable: String(c.is_nullable).toUpperCase() === 'YES',
      identity: (status & 128) !== 0,
      position: Number(c.ordinal_position) || colid,
    };
  });

  let sample = { rows: [], columns: [] };
  let sampleError = null;
  try {
    const r = await db.query(conn.id, `SELECT TOP ${SAMPLE_LIMIT} * FROM [${table}]`, 0);
    // Sürücü null değerli anahtarları atlar ve kolon sırasını korumaz.
    // Bu yüzden örnek tabloyu tablo tanımındaki kolon sırasına göre kurup
    // eksik anahtarları null ile doldururuz; aksi halde tüm örnek satırlarda
    // null olan kolonlar tabloda hiç görünmez ve sıra karışık olur.
    const names = columnDefs.length ? columnDefs.map((c) => c.name) : r.columns;
    const rows = r.rows.map((row) => {
      const byUpper = new Map(
        Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]),
      );
      const out = {};
      for (const n of names) {
        const v = byUpper.get(n.toUpperCase());
        out[n] = v === undefined ? null : v;
      }
      return out;
    });
    sample = { rows, columns: names };
  } catch (e) {
    sampleError = e.message;
  }

  return {
    columns: columnDefs,
    indexes,
    sample: { columns: sample.columns, rows: sample.rows, error: sampleError },
  };
}

/**
 * PostgreSQL: tablo listesi.
 *
 * Satır sayısı varsayılan olarak ÇEKİLMEZ; açıkça istenirse ANALYZE
 * istatistiğinden (`pg_class.reltuples`) yaklaşık değer alınır — asla
 * `COUNT(*)` taraması yapılmaz.
 * @param {object} conn
 * @param {{includeRowCounts?: *}} [opts]
 */
async function pgTables(conn, opts = {}) {
  const includeRowCounts = wantsRowCounts(opts.includeRowCounts);
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query(`
      SELECT c.relname AS name,
             CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END AS type
             ${includeRowCounts ? ', c.reltuples::bigint AS row_count' : ''}
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       ORDER BY c.relname`);
    return rows.map((r) => ({
      name: r.name,
      type: r.type,
      rowCount: includeRowCounts && Number(r.row_count) >= 0 ? Number(r.row_count) : null,
      rowCountSource: includeRowCounts ? 'pg_class.reltuples (tahmini)' : null,
    }));
  });
}

/**
 * PostgreSQL: tek tablonun kolonları, indeksleri ve örnek satırları.
 * @param {object} conn
 * @param {string} table
 */
async function pgTableDetail(conn, table) {
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const cols = await client.query(
      `SELECT column_name, data_type, is_nullable, ordinal_position,
              character_maximum_length, numeric_precision, numeric_scale
         FROM information_schema.columns
        WHERE table_name = $1
        ORDER BY ordinal_position`,
      [table],
    );
    const idx = await client.query(
      `SELECT i.relname AS index_name,
              ix.indisunique AS is_unique,
              ix.indisprimary AS is_primary,
              array_agg(a.attname ORDER BY k.ord) AS columns
         FROM pg_index ix
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE t.relname = $1
        GROUP BY i.relname, ix.indisunique, ix.indisprimary
        ORDER BY i.relname`,
      [table],
    );
    let sample = { rows: [], columns: [] };
    let sampleError = null;
    try {
      const r = await client.query(`SELECT * FROM "${table.replace(/"/g, '""')}" LIMIT ${SAMPLE_LIMIT}`);
      sample = { rows: r.rows, columns: r.fields.map((f) => f.name) };
    } catch (e) {
      sampleError = e.message;
    }
    return {
      columns: cols.rows.map((c) => ({
        name: c.column_name,
        type: c.data_type,
        nullable: c.is_nullable === 'YES',
        identity: false,
        position: c.ordinal_position,
      })),
      indexes: idx.rows.map((i) => ({
        name: i.index_name,
        indid: null,
        keyCount: i.columns.length,
        unique: i.is_unique,
        clustered: false,
        primary: i.is_primary,
        columns: i.columns,
      })),
      sample: { columns: sample.columns, rows: sample.rows, error: sampleError },
    };
  });
}

/**
 * Sybase: tüm tabloların `*_ID` sütunlarını tek sorguda getirir.
 * Yalnızca ilişki TAHMİNİ için kullanılır (işlem yapılmaz).
 * @param {object} conn
 * @returns {Promise<Map<string, Array<{name:string}>>>}
 */
async function sybaseIdColumns(conn, database) {
  const db = await sybaseManager(conn, database);
  const r = await db.query(
    conn.id,
    `SELECT o.name AS table_name, c.name AS column_name
       FROM syscolumns c
       JOIN sysobjects o ON c.id = o.id
      WHERE o.type = char(85)
        AND c.name LIKE char(37) + char(95) + char(73) + char(68)`,
    0,
  );
  const map = new Map();
  for (const row of r.rows) {
    const t = String(row.table_name).trim();
    const c = String(row.column_name).trim();
    if (!map.has(t)) map.set(t, []);
    map.get(t).push({ name: c });
  }
  return map;
}

/**
 * PostgreSQL: tüm tabloların `*_id` sütunlarını tek sorguda getirir.
 * @param {object} conn
 * @returns {Promise<Map<string, Array<{name:string}>>>}
 */
async function pgIdColumns(conn) {
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query(`
      SELECT table_name, column_name
        FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
         AND column_name ILIKE '%\\_id'`);
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.table_name)) map.set(row.table_name, []);
      map.get(row.table_name).push({ name: row.column_name });
    }
    return map;
  });
}

/**
 * İlişkinin kolon çiftlerini normalize eder (yeni `pairs` ya da eski `via`/`toVia`).
 * @param {object} rel
 * @returns {Array<{from:string,to:string}>}
 */
function relPairs(rel) {
  if (Array.isArray(rel?.pairs) && rel.pairs.length) {
    return rel.pairs
      .map((p) => ({ from: p?.from, to: p?.to || p?.from }))
      .filter((p) => p.from);
  }
  if (rel?.via) return [{ from: rel.via, to: rel.toVia || rel.via }];
  return [];
}

/** Kolon çiftlerini tekilleştirme anahtarına çevirir. */
function pairsKey(pairs) {
  return pairs.map((p) => `${p.from}>${p.to}`.toUpperCase()).join('&');
}

/**
 * schema.yaml'daki ilişkileri normalize eder.
 * @param {object} db schema.yaml databases.<env>
 * @returns {Array<object>}
 */
function yamlRelations(db) {
  const out = [];
  const tables = db?.tables || {};
  for (const [table, def] of Object.entries(tables)) {
    for (const rel of def?.relationships || []) {
      if (!rel || !rel.to) continue;
      const verified = rel.source === 'verified' && rel.confidence === 'high';
      const pairs = relPairs(rel);
      out.push({
        from: table,
        via: rel.via || pairs[0]?.from || null,
        to: rel.to,
        toVia: rel.toVia || pairs[0]?.to || null,
        pairs,
        confidence: rel.confidence || 'low',
        source: rel.source || 'tentative',
        note: rel.note || null,
        kind: verified ? 'verified' : 'prediction',
      });
    }
  }
  return out;
}

/**
 * Sütun adından ilişki tahmini üretir (SADECE GÖSTERİM).
 * `X_ID` sütunu varsa ve `X` adlı tablo varsa aday ilişki.
 * @param {Array<{name:string}>} tables
 * @param {Map<string, Array<{name:string}>>} columnsByTable
 * @returns {Array<object>}
 */
function inferredRelations(tables, columnsByTable) {
  const names = new Set(tables.map((t) => t.name.toUpperCase()));
  // Hedef tablonun bilinen kolonları (büyük harf -> gerçek ad).
  const colsByTableUpper = new Map();
  for (const [t, cols] of columnsByTable) {
    colsByTableUpper.set(
      String(t).toUpperCase(),
      new Map((cols || []).map((c) => [String(c.name).toUpperCase(), c.name])),
    );
  }
  const out = [];
  const seen = new Set();
  for (const [table, cols] of columnsByTable) {
    for (const col of cols) {
      const upper = col.name.toUpperCase();
      // ARSIVOID/ORGOID ortak anahtar kolonlarıdır; FK tahmini üretilmez (örn. ARSIVOID -> ARSIV sahte eşleşmesi).
      if (upper === 'ARSIVOID' || upper === 'ORGOID') continue;
      // X_ID, X_OID veya XOID -> X tablosu var mı?
      const m = /^(.+?)(?:_)?(?:OID|ID)$/.exec(upper);
      if (!m) continue;
      const candidate = m[1].replace(/_$/, '');
      if (!candidate || !names.has(candidate) || candidate === table.toUpperCase()) continue;

      // Hedef kolon doğrulaması: hedef tabloda aynı adlı kolon, OID veya ARSIVOID olmalı.
      // Hiçbiri yoksa (veya hedef kolonları bilinmiyorsa) tahmin ÜRETİLMEZ.
      const targetCols = colsByTableUpper.get(candidate);
      if (!targetCols || !targetCols.size) continue;
      const toVia = targetCols.get(upper) || targetCols.get('OID') || targetCols.get('ARSIVOID') || null;
      if (!toVia) continue;

      const key = `${table}|${upper}|${candidate}|${String(toVia).toUpperCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        from: table,
        via: col.name,
        to: candidate,
        toVia,
        confidence: 'low',
        source: 'inferred',
        note: 'Sütun adından çıkarıldı (doğrulanmadı).',
        kind: 'prediction',
      });
    }
  }
  return out;
}

/**
 * Bağlantı için tüm şema bilgisini döndürür (önbellekli).
 * Satır sayıları varsayılan olarak alınmaz; istenirse
 * `getSchema(name, db, { includeRowCounts: true })` (katalog tahmini).
 * @param {string} connectionName
 * @param {string} [database] - seçili veritabanı (yoksa config'deki dbname)
 * @param {{includeRowCounts?: *}} [opts]
 */
export async function getSchema(connectionName, database, opts = {}) {
  const includeRowCounts = wantsRowCounts(opts.includeRowCounts);
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const dbName = database || conn.dbname || null;

  const cacheKey = `${connectionName}::${dbName || ''}::${includeRowCounts ? 'rows' : 'norows'}`;
  const cached = tableCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

  const tables = conn.type === 'sybase'
    ? await sybaseTables(conn, dbName, { includeRowCounts })
    : await pgTables(conn, { includeRowCounts });

  const { env, db, doc } = yamlForConnection(connectionName, conn);
  const documented = db?.tables || {};

  // Tanımlı tabloların kolon adlarını yaml'dan al.
  const columnsByTable = new Map();
  for (const [t, def] of Object.entries(documented)) {
    const cols = Object.keys(def?.columns || {}).map((name) => ({ name }));
    if (cols.length) columnsByTable.set(t, cols);
  }

  // Tahminler için canlı `*_ID` sütunlarını da ekle (tek sorgu).
  try {
    const live = conn.type === 'sybase'
      ? await sybaseIdColumns(conn, dbName)
      : await pgIdColumns(conn);
    for (const [t, cols] of live) {
      const existing = columnsByTable.get(t) || [];
      const seen = new Set(existing.map((c) => c.name.toUpperCase()));
      for (const c of cols) {
        if (!seen.has(c.name.toUpperCase())) existing.push(c);
      }
      columnsByTable.set(t, existing);
    }
  } catch {
    /* tahmin verisi alınamazsa şema yine döner */
  }

  const relations = yamlRelations(db);
  // YAML'da tanımlı bir ilişki (kesin ya da tahmin) canlı çıkarımla tekrarlanmasın.
  const knownKeys = new Set(
    relations.map((r) => `${r.from}|${r.to}|${pairsKey(r.pairs)}`.toUpperCase()),
  );
  const predictions = inferredRelations(tables, columnsByTable).filter(
    (p) => !knownKeys.has(
      `${p.from}|${p.to}|${pairsKey(relPairs(p))}`.toUpperCase(),
    ),
  );

  // schema.yaml belirli bir VT için yazılmıştır. Kaynak tablo seçili VT'de
  // varsa ilişki gösterilir; hedef tablo yoksa `targetMissing` ile işaretlenir
  // (ör. sözlük ilişkileri operasyonel EVDB'yi gösterir, arşiv VT'sinde hedef yok).
  const tableNames = new Set(tables.map((t) => t.name.toUpperCase()));
  const fromInDb = (r) => tableNames.has(r.from.toUpperCase());
  const bothInDb = (r) => fromInDb(r) && tableNames.has(r.to.toUpperCase());
  const relationsInDb = relations
    .filter(fromInDb)
    .map((r) => (bothInDb(r) ? r : { ...r, targetMissing: true }));
  const predictionsInDb = predictions.filter(bothInDb);
  const missingDocumented = Object.keys(documented).filter(
    (t) => !tableNames.has(t.toUpperCase()),
  );

  const data = {
    connection: connectionName,
    type: conn.type,
    database: dbName,
    currentDatabase: await currentDatabase(conn, dbName).catch(() => null),
    environment: conn.environment || env || null,
    generatedAt: new Date().toISOString(),
    schemaYaml: schemaYamlPath(),
    schemaYamlFound: Boolean(db),
    commonPrimaryKey: doc?.common_primary_key || [],
    businessKeys: doc?.business_keys || {},
    rowCountsIncluded: includeRowCounts,
    rowCountSource: includeRowCounts
      ? (conn.type === 'sybase' ? 'systabstats.rowcnt (tahmini)' : 'pg_class.reltuples (tahmini)')
      : null,
    tables: tables.map((t) => {
      const def = documented[t.name];
      return {
        ...t,
        documented: Boolean(def),
        description: def?.description || null,
        primaryKey: def?.primary_key || null,
      };
    }),
    relations: relationsInDb,
    predictions: predictionsInDb,
    missingDocumented,
  };

  tableCache.set(cacheKey, { at: Date.now(), data });
  return data;
}

/** sp_spaceused çıktısından satır sayısını (büyük/küçük harf duyarsız) ayıklar. */
function parseSpaceUsedRowCount(row) {
  if (!row || typeof row !== 'object') return null;
  const wanted = ['rowtotal', 'rows', 'row_count', 'rowcount'];
  for (const [k, v] of Object.entries(row)) {
    if (!wanted.includes(k.toLowerCase())) continue;
    const n = Number(String(v).replace(/[^\d-]/g, ''));
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * Tek tablonun yaklaşık satır sayısı — yalnızca açık istekle çağrılır.
 * Sybase: `sp_spaceused` (tarama yapmaz). PostgreSQL: `pg_class.reltuples`.
 * `COUNT(*)` hiçbir durumda çalıştırılmaz.
 * @param {string} connectionName
 * @param {string} table
 * @param {string} [database]
 */
export async function getTableRowCount(connectionName, table, database) {
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const dbName = database || conn.dbname || null;
  const base = { connection: connectionName, database: dbName, table, type: conn.type };

  if (conn.type === 'sybase') {
    const db = await sybaseManager(conn, dbName);
    try {
      const r = await db.query(conn.id, `sp_spaceused ${sqlStr(table)}`, 0);
      const rowCount = parseSpaceUsedRowCount(r.rows && r.rows[0]);
      return { ...base, rowCount, rowCountSource: 'sp_spaceused', error: null };
    } catch (e) {
      return { ...base, rowCount: null, rowCountSource: 'sp_spaceused', error: e.message };
    }
  }

  if (conn.type === 'pg') {
    const { withClient } = await import('../mcp/db/pg.mjs');
    return withClient(conn, async (client) => {
      const { rows } = await client.query(
        `SELECT c.reltuples::bigint AS row_count
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = $1 AND c.relkind IN ('r', 'p', 'm')
            AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY c.oid
          LIMIT 1`,
        [table],
      );
      const n = rows[0] ? Number(rows[0].row_count) : NaN;
      return {
        ...base,
        rowCount: Number.isFinite(n) && n >= 0 ? n : null,
        rowCountSource: 'pg_class.reltuples (tahmini)',
        error: null,
      };
    });
  }

  throw new Error(`Desteklenmeyen VT tipi: ${conn.type}`);
}

/**
 * Tek tablo detayı (kolonlar, indeksler, örnek veri) — önbellekli.
 * @param {string} connectionName
 * @param {string} table
 * @param {string} [database]
 */
export async function getTableDetail(connectionName, table, database) {
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const dbName = database || conn.dbname || null;

  const key = `${connectionName}::${dbName || ''}::${table}`;
  const cached = detailCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

  const detail = conn.type === 'sybase'
    ? await sybaseTableDetail(conn, table, dbName)
    : await pgTableDetail(conn, table);

  const { db } = yamlForConnection(connectionName, conn);
  const def = db?.tables?.[table] || null;

  // Sözlükten gelen kolon açıklamalarını canlı kolon listesine iliştir.
  const yamlCols = def?.columns || {};
  const columns = (detail.columns || []).map((c) => {
    const y = yamlCols[c.name] || yamlCols[c.name.toUpperCase()];
    return y?.desc ? { ...c, description: y.desc } : c;
  });

  const data = {
    connection: connectionName,
    database: dbName,
    table,
    documented: Boolean(def),
    description: def?.description || null,
    primaryKey: def?.primary_key || null,
    yamlColumns: def?.columns || null,
    relations: (def?.relationships || []).map((r) => ({
      via: r.via || null,
      to: r.to,
      toVia: r.toVia || r.via || null,
      pairs: relPairs(r),
      confidence: r.confidence || 'low',
      source: r.source || 'tentative',
      note: r.note || null,
      kind: r.source === 'verified' && r.confidence === 'high' ? 'verified' : 'prediction',
    })),
    ...detail,
    columns,
  };

  detailCache.set(key, { at: Date.now(), data });
  return data;
}

/** Önbelleği temizler (Yenile düğmesi). */
export function clearSchemaCache(connectionName, database) {
  if (!connectionName) {
    tableCache.clear();
    detailCache.clear();
    // Önbellekteki yöneticilerin Java köprülerini kapat (yetim süreç bırakma).
    for (const manager of managerCache.values()) {
      try {
        manager.close?.();
      } catch {
        /* yut */
      }
    }
    managerCache.clear();
    return;
  }
  const prefix = `${connectionName}::`;
  for (const k of tableCache.keys()) {
    if (k.startsWith(prefix) && (!database || k.startsWith(`${prefix}${database}::`))) tableCache.delete(k);
  }
  for (const k of detailCache.keys()) {
    if (k.startsWith(prefix) && (!database || k.startsWith(`${prefix}${database}::`))) {
      detailCache.delete(k);
    }
  }
  // Veritabanı belirtilmişse yalnızca o veritabanının yöneticisini kapat.
  if (database) {
    const key = `${connectionName}::${database}`;
    const manager = managerCache.get(key);
    if (manager) {
      try {
        manager.close?.();
      } catch {
        /* yut */
      }
      managerCache.delete(key);
    }
  }
}
