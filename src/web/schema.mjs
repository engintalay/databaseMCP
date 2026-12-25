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

/** Global config dizini. */
function configDir() {
  const base = process.env.XDG_CONFIG_HOME
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  return path.join(base, 'databaseMCP');
}

/** Şema dosyaları dizini. */
function schemasDir() {
  return path.join(configDir(), 'schemas');
}

/** Şema dosyası yolu: schemas/<schema>.yaml. */
export function schemaYamlPath(schemaName) {
  return path.join(schemasDir(), `${schemaName}.yaml`);
}

/** Bağlantı → şema eşleme dosyası. */
function bindingsPath() {
  return path.join(configDir(), 'schema-bindings.yaml');
}

/** Çapraz join izin dosyası. */
function crossJoinsPath() {
  return path.join(configDir(), 'schema-cross-joins.yaml');
}

/** Dosya başına ham YAML önbelleği: schemaName -> { mtimeMs, data } */
const yamlCache = new Map();
/** schema-bindings.yaml önbelleği. */
let bindingsCache = { mtimeMs: 0, data: null };
/** schema-cross-joins.yaml önbelleği. */
let crossJoinsCache = { mtimeMs: 0, data: null };

/** Meta anahtar mı? (`_NOT`, `_...`) */
function isMetaKey(key) {
  return String(key || '').startsWith('_');
}

/** İki ilişki listesini tekilleştirerek birleştirir (çocuk kazanır). */
function mergeRelationships(baseRels, childRels) {
  const out = [];
  const seen = new Set();
  const keyOf = (r) => {
    if (!r || !r.to) return null;
    const pairs = relPairs(r);
    return `${String(r.to).toUpperCase()}|${pairsKey(pairs)}`;
  };
  for (const r of [...(childRels || []), ...(baseRels || [])]) {
    const k = keyOf(r);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** Taban ve çocuk şema dokümanlarını birleştirir. */
function mergeSchemaDocs(baseDoc, childDoc) {
  const baseTables = baseDoc?.tables || {};
  const childTables = childDoc?.tables || {};
  const tables = {};
  for (const name of new Set([...Object.keys(baseTables), ...Object.keys(childTables)])) {
    if (isMetaKey(name)) continue;
    const b = baseTables[name];
    const c = childTables[name];
    if (b && c) {
      tables[name] = {
        ...b,
        ...c,
        relationships: mergeRelationships(b.relationships, c.relationships),
      };
    } else {
      tables[name] = c || b;
    }
  }
  return {
    ...(baseDoc || {}),
    ...(childDoc || {}),
    tables,
  };
}

/** Ham şema dosyasını okur (extends birleştirmeden). */
function readRawSchemaDoc(schemaName) {
  const p = schemaYamlPath(schemaName);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return { doc: null, mtimeMs: 0 };
  }
  const cached = yamlCache.get(schemaName);
  if (cached && cached.mtimeMs === st.mtimeMs) return { doc: cached.data, mtimeMs: st.mtimeMs };
  try {
    const data = yaml.load(fs.readFileSync(p, 'utf8')) || {};
    yamlCache.set(schemaName, { mtimeMs: st.mtimeMs, data });
    return { doc: data, mtimeMs: st.mtimeMs };
  } catch (e) {
    return { doc: { tables: {}, error: `schema okunamadı: ${e.message}` }, mtimeMs: st.mtimeMs };
  }
}

/**
 * Şema dosyasını okur (mtime değişmedikçe önbellekten).
 * `extends` varsa taban dosyayla birleştirir (çocuk kazanır).
 * Dosya yoksa boş yapı döndürür.
 * @param {string} schemaName
 * @returns {{version?:number, schema?:string, common_primary_key?:string[], business_keys?:object, tables?:object}}
 */
export function loadSchemaYaml(schemaName) {
  if (!schemaName || schemaName === 'unbound') return { tables: {} };
  const { doc, mtimeMs } = readRawSchemaDoc(schemaName);
  if (!doc) return { tables: {} };
  if (!doc.extends) return doc;

  const baseName = String(doc.extends);
  const base = loadSchemaYaml(baseName);
  const merged = mergeSchemaDocs(base, doc);
  // Taban değişirse çocuk önbelleği de tazelensin diye birleşik sonucu
  // ayrı anahtarda tutmuyoruz; ham dosya mtime'ı yeterli, taban her çağrıda
  // kendi mtime'ına göre önbellekten gelir.
  return merged;
}

/**
 * Şema önbelleğini geçersiz kılar (dosya yazıldıktan sonra).
 * Verilen şemanın kendisi, tabanı ve onu extends eden çocukları temizlenir.
 * @param {string} [schemaName]
 */
export function invalidateSchemaYaml(schemaName) {
  if (!schemaName) {
    yamlCache.clear();
    return;
  }
  const affected = new Set([schemaName]);
  const own = yamlCache.get(schemaName)?.data;
  if (own?.extends) affected.add(String(own.extends));
  for (const [name, entry] of yamlCache) {
    if (entry?.data?.extends && String(entry.data.extends) === schemaName) affected.add(name);
  }
  for (const name of affected) yamlCache.delete(name);
}

/** schema-bindings.yaml'ı okur (mtime önbellekli). */
export function loadBindings() {
  const p = bindingsPath();
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return { version: 1, bindings: {} };
  }
  if (bindingsCache.data && bindingsCache.mtimeMs === st.mtimeMs) return bindingsCache.data;
  try {
    const data = yaml.load(fs.readFileSync(p, 'utf8')) || {};
    if (!data.bindings || typeof data.bindings !== 'object') data.bindings = {};
    bindingsCache = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return { version: 1, bindings: {} };
  }
}

/** dbname'den şema adı türetir; eşleşmezse null. */
export function deriveSchemaFromDbname(dbname) {
  const db = String(dbname || '').trim().toUpperCase();
  if (!db) return null;
  if (db === 'EVDB' || db === 'EVDO' || db === 'RAPOR') return 'evdb';
  if (/^EVDO_\d+$/.test(db)) return 'evdo_data';
  if (/^ARC_EVDO_\d+$/.test(db)) return 'arc_evdo';
  if (db === 'EHACIZ') return 'ehaciz';
  if (db === 'SICIL') return 'sicil';
  return null;
}

/**
 * Bağlantının şema adını çözer:
 * seçili VT (database) türetme → schema-bindings.yaml → config.json `schema`
 * → bağlantının dbname türetme → unbound.
 * @param {string} connectionName
 * @param {string|null} [database] Seçili veritabanı (VT)
 * @returns {string} şema adı veya 'unbound'
 */
export function resolveSchemaForConnection(connectionName, database = null) {
  // Aynı bağlantı üzerinden farklı VT seçilebilir (ör. EVDB bağlantısıyla
  // EHACIZ). Seçili VT bilinen bir şemaya karşılık geliyorsa o kullanılır.
  if (database) {
    const derivedDb = deriveSchemaFromDbname(database);
    if (derivedDb) return derivedDb;
  }

  const bindings = loadBindings().bindings || {};
  const bound = bindings[connectionName];
  if (bound?.schema && bound.schema !== 'unbound') return String(bound.schema);

  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) return 'unbound';
  if (raw.schema) return String(raw.schema);
  const derived = deriveSchemaFromDbname(raw.dbname || raw.database);
  return derived || 'unbound';
}

/**
 * Bağlantı için şema dokümanını döndürür.
 * @param {string} connectionName
 * @param {object} conn config bağlantısı
 * @param {string|null} [database] Seçili veritabanı (VT)
 */
export function yamlForConnection(connectionName, conn, database = null) {
  const schemaName = resolveSchemaForConnection(connectionName, database);
  const env = conn?.environment || null;
  if (schemaName === 'unbound') {
    return { schema: 'unbound', env, db: null, doc: { tables: {} }, unbound: true };
  }
  const doc = loadSchemaYaml(schemaName);
  return { schema: schemaName, env, db: doc, doc, unbound: false };
}

/**
 * Tablo yedek mi? `status: backup|archive` veya tarih ekli ad.
 * Elle `status: active` her zaman önceliklidir.
 * @param {string} name
 * @param {object} [def]
 */
export function isBackupTable(name, def) {
  const status = String(def?.status || '').toLowerCase();
  if (status === 'active') return false;
  if (status === 'backup' || status === 'archive') return true;
  return /_\d{4}(\d{2})?(\d{2})?$/.test(String(name || ''));
}

/** schema-cross-joins.yaml'ı okur (mtime önbellekli). */
export function loadCrossJoins() {
  const p = crossJoinsPath();
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return { version: 1, rules: {} };
  }
  if (crossJoinsCache.data && crossJoinsCache.mtimeMs === st.mtimeMs) return crossJoinsCache.data;
  try {
    const data = yaml.load(fs.readFileSync(p, 'utf8')) || {};
    if (!data.rules || typeof data.rules !== 'object') data.rules = {};
    crossJoinsCache = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return { version: 1, rules: {} };
  }
}

/**
 * Yönlü çapraz join izni: fromSchema → toSchema.
 * Aynı şema her zaman izinlidir; farklı şema için kural gerekir.
 * @param {string} fromSchema
 * @param {string} toSchema
 */
export function canCrossJoin(fromSchema, toSchema) {
  const from = String(fromSchema || '').toLowerCase();
  const to = String(toSchema || '').toLowerCase();
  if (!from || !to) return false;
  if (from === to) return true;
  const rules = loadCrossJoins().rules || {};
  const allowed = rules[from] || rules[from.toUpperCase()] || [];
  return Array.isArray(allowed) && allowed.map((s) => String(s).toLowerCase()).includes(to);
}

/** YAML dosyasını atomik yazar. */
function writeYamlAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, yaml.dump(data, { lineWidth: 120, noRefs: true }), 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * config.json bağlantılarıyla schema-bindings.yaml'ı günceller.
 * Mevcut bağlantıların eşlemesi korunur; silinen bağlantıların kaydı temizlenir.
 */
export function syncBindings() {
  const { connections } = loadConfig();
  const existing = loadBindings().bindings || {};
  const bindings = {};
  for (const [name, raw] of Object.entries(connections)) {
    const prev = existing[name];
    let schema = prev?.schema;
    if (!schema || schema === 'unbound') {
      schema = raw?.schema ? String(raw.schema) : (deriveSchemaFromDbname(raw?.dbname || raw?.database) || 'unbound');
    }
    bindings[name] = {
      schema,
      dbname: raw?.dbname || raw?.database || null,
      environment: raw?.environment || null,
    };
  }
  const doc = {
    version: 1,
    updated_at: new Date().toISOString(),
    bindings,
  };
  writeYamlAtomic(bindingsPath(), doc);
  bindingsCache = { mtimeMs: 0, data: null };
  return bindings;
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
 * Sybase: tüm tabloların kolonlarını tek sorguda getirir (syncSchema için).
 * @returns {Promise<Map<string, Array<{name:string,type:string,identity:boolean}>>>}
 */
async function sybaseAllColumns(conn, database) {
  const db = await sybaseManager(conn, database);
  const r = await db.query(
    conn.id,
    `SELECT o.name AS table_name, c.name AS column_name, t.name AS type_name,
            c.length, c.prec, c.scale, c.status
       FROM syscolumns c
       JOIN sysobjects o ON c.id = o.id
       JOIN systypes t ON c.type = t.usertype
      WHERE o.type IN (char(85), char(86))
      ORDER BY o.name, c.colid`,
    0,
  );
  const map = new Map();
  for (const row of r.rows) {
    const t = String(row.table_name).trim();
    if (!map.has(t)) map.set(t, []);
    map.get(t).push({
      name: String(row.column_name).trim(),
      type: formatType(row.type_name, row.length, row.prec, row.scale),
      identity: (Number(row.status) & 128) !== 0,
    });
  }
  return map;
}

/**
 * PostgreSQL: tüm tabloların kolonlarını tek sorguda getirir (syncSchema için).
 * @returns {Promise<Map<string, Array<{name:string,type:string,identity:boolean}>>>}
 */
async function pgAllColumns(conn) {
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query(`
      SELECT table_name, column_name, data_type
        FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_name, ordinal_position`);
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.table_name)) map.set(row.table_name, []);
      map.get(row.table_name).push({
        name: row.column_name,
        type: row.data_type,
        identity: false,
      });
    }
    return map;
  });
}

/**
 * Sybase: tüm tabloların birincil anahtar kolonlarını getirir (syncSchema için).
 * PK constraint'inin işaret ettiği index adı `sysconstraints`'ten alınır,
 * kolon listesi `sp_helpindex` çıktısından okunur.
 * @returns {Promise<Map<string, string[]>>}
 */
async function sybasePrimaryKeys(conn, database) {
  const db = await sybaseManager(conn, database);
  const pkIdx = await db.query(
    conn.id,
    `SELECT o.name AS table_name, i.name AS index_name
       FROM sysconstraints co
       JOIN sysobjects o ON co.tableid = o.id
       JOIN sysindexes i ON i.id = co.tableid AND i.indid = co.indexid
      WHERE co.type = 'P'`,
    0,
  );
  const indexByTable = new Map();
  for (const row of pkIdx.rows) {
    const t = String(row.table_name).trim();
    const idx = String(row.index_name).trim();
    if (t && idx && !indexByTable.has(t)) indexByTable.set(t, idx);
  }
  const map = new Map();
  for (const [table, indexName] of indexByTable) {
    try {
      const h = await db.query(conn.id, `sp_helpindex ${sqlStr(table)}`, 0);
      const row = h.rows.find((r) => String(r.index_name || '').trim() === indexName);
      const keys = String(row?.index_keys || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (keys.length) map.set(table, keys);
    } catch {
      /* tek tablo hatası diğerlerini durdurmaz */
    }
  }
  return map;
}

/**
 * PostgreSQL: tüm tabloların birincil anahtar kolonlarını tek sorguda getirir.
 * @returns {Promise<Map<string, string[]>>}
 */
async function pgPrimaryKeys(conn) {
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query(`
      SELECT tc.table_name, kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
         AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY tc.table_name, kcu.ordinal_position`);
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.table_name)) map.set(row.table_name, []);
      map.get(row.table_name).push(row.column_name);
    }
    return map;
  });
}

/**
 * Canlı metadata'yı şema YAML dosyasına yazar.
 * Elle girilen alanlar (description, note, relationships, business_keys,
 * kolon desc) korunur; canlıda olmayan tablolar `status: stale` işaretlenir.
 * @param {string} connectionName
 * @param {string|null} [database] Hedef VT (verilmezse bağlantının dbname'i)
 */
export async function syncSchema(connectionName, database = null) {
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const schemaName = resolveSchemaForConnection(connectionName, database);
  if (schemaName === 'unbound') {
    throw new Error(`Bağlantı bir şemaya bağlı değil (unbound): ${connectionName}`);
  }

  const rawDoc = readRawSchemaDoc(schemaName).doc || {};
  const existingTables = rawDoc.tables || {};
  const dbName = database || conn.dbname || null;

  const liveTables = conn.type === 'sybase'
    ? await sybaseTables(conn, dbName, {})
    : await pgTables(conn, {});
  const liveCols = conn.type === 'sybase'
    ? await sybaseAllColumns(conn, dbName)
    : await pgAllColumns(conn);
  const livePks = conn.type === 'sybase'
    ? await sybasePrimaryKeys(conn, dbName).catch(() => new Map())
    : await pgPrimaryKeys(conn).catch(() => new Map());

  const tables = {};
  const liveNames = new Set();
  for (const t of liveTables) {
    const name = t.name;
    liveNames.add(name);
    const existing = existingTables[name] || {};
    const existingCols = existing.columns || {};
    const pk = livePks.get(name) || [];
    const pkSet = new Set(pk.map((c) => c.toUpperCase()));
    const columns = {};
    const seenCols = new Set();
    for (const lc of liveCols.get(name) || []) {
      const prev = existingCols[lc.name] || existingCols[lc.name.toUpperCase()] || {};
      columns[lc.name] = {
        ...prev,
        type: lc.type || prev.type,
        ...(lc.identity ? { identity: true } : {}),
        ...(pkSet.has(lc.name.toUpperCase()) ? { pk: true } : {}),
      };
      seenCols.add(lc.name.toUpperCase());
    }
    // Canlıda görünmeyen ama elle belgelenmiş kolonları koru.
    for (const [cname, cdef] of Object.entries(existingCols)) {
      if (!seenCols.has(cname.toUpperCase())) columns[cname] = cdef;
    }
    const status = ['backup', 'archive'].includes(String(existing.status || '').toLowerCase())
      ? existing.status
      : 'active';
    const liveType = t.type === 'view' ? 'view' : 'table';
    const typeField = liveType === 'view' || existing.type ? { type: liveType } : {};
    tables[name] = {
      ...existing,
      ...typeField,
      status,
      ...(pk.length ? { primary_key: pk } : {}),
      columns,
    };
  }

  let staleCount = 0;
  for (const [name, def] of Object.entries(existingTables)) {
    if (isMetaKey(name) || liveNames.has(name)) continue;
    tables[name] = { ...(def || {}), status: 'stale' };
    staleCount += 1;
  }

  const doc = {
    ...rawDoc,
    version: rawDoc.version || 1,
    schema: rawDoc.schema || schemaName,
    updated_at: new Date().toISOString(),
    source: 'live-sync',
    tables,
  };
  writeYamlAtomic(schemaYamlPath(schemaName), doc);
  invalidateSchemaYaml(schemaName);
  clearSchemaCache(connectionName, null);
  return {
    schema: schemaName,
    tables: Object.keys(tables).length,
    stale: staleCount,
    updatedAt: doc.updated_at,
  };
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
function inferredRelations(tables, columnsByTable, documented = {}) {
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
      // Skor: tam ad eşleşmesi (X_OID -> X.X_OID) > X_ID -> X.OID > ARSIVOID;
      // hedef kolon PK ise ek puan.
      let score = 1;
      if (targetCols.get(upper)) score = 3;
      else if (targetCols.get('OID')) score = 2;
      const targetPk = (documented?.[candidate]?.primary_key || [])
        .map((c) => String(c).toUpperCase());
      if (targetPk.includes(String(toVia).toUpperCase())) score += 1;
      out.push({
        from: table,
        via: col.name,
        to: candidate,
        toVia,
        confidence: 'low',
        source: 'inferred',
        note: 'Sütun adından çıkarıldı (doğrulanmadı).',
        kind: 'prediction',
        score,
      });
    }
  }
  return out;
}

/** Boolean bayrak normalize eder. */
function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * Bağlantı için tüm şema bilgisini döndürür (önbellekli).
 * Satır sayıları varsayılan olarak alınmaz; istenirse
 * `getSchema(name, db, { includeRowCounts: true })` (katalog tahmini).
 * Yedek tablolar varsayılan gizli (`includeBackups`), `stale` tablolar
 * varsayılan gizli (`includeStale`), `offline` canlı metadata sorgusu yapmaz.
 * @param {string} connectionName
 * @param {string} [database] - seçili veritabanı (yoksa config'deki dbname)
 * @param {{includeRowCounts?: *, includeBackups?: *, includeStale?: *, offline?: *}} [opts]
 */
export async function getSchema(connectionName, database, opts = {}) {
  const includeRowCounts = wantsRowCounts(opts.includeRowCounts);
  const includeBackups = truthy(opts.includeBackups);
  const includeStale = truthy(opts.includeStale);
  const offline = truthy(opts.offline);
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const dbName = database || conn.dbname || null;

  const cacheKey = `${connectionName}::${dbName || ''}::${includeRowCounts ? 'rows' : 'norows'}`
    + `::${includeBackups ? 'b' : 'nb'}::${includeStale ? 's' : 'ns'}::${offline ? 'off' : 'on'}`;
  const cached = tableCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

  const { schema: schemaName, env, db, doc, unbound } = yamlForConnection(connectionName, conn, database);
  const allDocumented = db?.tables || {};
  const isExcluded = (name) => {
    if (isMetaKey(name)) return true;
    const def = allDocumented[name];
    if (!includeBackups && isBackupTable(name, def)) return true;
    if (!includeStale && String(def?.status || '').toLowerCase() === 'stale') return true;
    return false;
  };
  const documented = {};
  for (const [name, def] of Object.entries(allDocumented)) {
    if (!isExcluded(name)) documented[name] = def;
  }

  let tables;
  let currentDb;
  if (offline) {
    tables = Object.entries(documented).map(([name, def]) => ({
      name,
      type: def?.type === 'view' ? 'view' : 'table',
      rowCount: null,
      rowCountSource: null,
    }));
    currentDb = dbName;
  } else {
    tables = conn.type === 'sybase'
      ? await sybaseTables(conn, dbName, { includeRowCounts })
      : await pgTables(conn, { includeRowCounts });
    tables = tables.filter((t) => !isExcluded(t.name));
    currentDb = await currentDatabase(conn, dbName).catch(() => null);
  }

  // Tanımlı tabloların kolon adlarını yaml'dan al.
  const columnsByTable = new Map();
  for (const [t, def] of Object.entries(documented)) {
    const cols = Object.keys(def?.columns || {}).map((name) => ({ name }));
    if (cols.length) columnsByTable.set(t, cols);
  }

  // Tahminler için canlı `*_ID` sütunlarını da ekle (tek sorgu).
  if (!offline) {
    try {
      const live = conn.type === 'sybase'
        ? await sybaseIdColumns(conn, dbName)
        : await pgIdColumns(conn);
      for (const [t, cols] of live) {
        if (isExcluded(t)) continue;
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
  }

  const relations = yamlRelations({ tables: documented })
    .filter((r) => !isExcluded(r.from) && !isExcluded(r.to));
  // YAML'da tanımlı bir ilişki (kesin ya da tahmin) canlı çıkarımla tekrarlanmasın.
  const knownKeys = new Set(
    relations.map((r) => `${r.from}|${r.to}|${pairsKey(r.pairs)}`.toUpperCase()),
  );
  const predictions = inferredRelations(tables, columnsByTable, documented).filter(
    (p) => !knownKeys.has(
      `${p.from}|${p.to}|${pairsKey(relPairs(p))}`.toUpperCase(),
    ),
  );

  // Şema belirli bir VT için yazılmıştır. Kaynak tablo seçili VT'de
  // varsa ilişki gösterilir; hedef tablo yoksa `targetMissing` ile işaretlenir
  // (ör. sözlük ilişkileri operasyonel EVDB'yi gösterir, arşiv VT'sinde hedef yok).
  const tableNames = new Set(tables.map((t) => t.name.toUpperCase()));
  const isExternal = (name) => String(name || '').includes('.');
  const fromInDb = (r) => tableNames.has(r.from.toUpperCase());
  const bothInDb = (r) => fromInDb(r) && (isExternal(r.to) || tableNames.has(r.to.toUpperCase()));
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
    currentDatabase: currentDb,
    environment: conn.environment || env || null,
    generatedAt: new Date().toISOString(),
    schema: schemaName,
    unbound: Boolean(unbound),
    warning: unbound
      ? `Bağlantı bir şemaya bağlı değil (unbound): ${connectionName}. schema-bindings.yaml veya config.json "schema" alanı tanımlayın.`
      : null,
    schemaYaml: schemaName !== 'unbound' ? schemaYamlPath(schemaName) : null,
    schemaYamlFound: Boolean(db) && !unbound,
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

  const { db } = yamlForConnection(connectionName, conn, database);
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
    yamlCache.clear();
    bindingsCache = { mtimeMs: 0, data: null };
    crossJoinsCache = { mtimeMs: 0, data: null };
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
