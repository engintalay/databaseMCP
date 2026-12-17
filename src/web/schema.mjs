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

/** connection -> { at, data } */
const tableCache = new Map();
/** `${connection}::${table}` -> { at, data } */
const detailCache = new Map();

/** schema.yaml yolu (global). */
function schemaYamlPath() {
  return path.join(os.homedir(), '.config', 'databaseMCP', 'schema.yaml');
}

let yamlCache = { mtimeMs: 0, data: null };

/**
 * schema.yaml'ı okur (mtime değişmedikçe önbellekten).
 * Dosya yoksa boş yapı döndürür.
 * @returns {{version?:number, common_primary_key?:string[], business_keys?:object, databases?:object}}
 */
function loadSchemaYaml() {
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
 * Bağlantı için schema.yaml'daki tanımı döndürür.
 * @param {string} connectionName
 * @param {object} conn config bağlantısı
 */
function yamlForConnection(connectionName, conn) {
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

/** Sybase bağlantısı için SybaseManager üretir. */
async function sybaseManager(conn) {
  const { SybaseManager } = await import('../mcp/db/sybase.mjs');
  return new SybaseManager([{ ...conn, name: conn.id }]);
}

/**
 * Sybase: tablo ve view listesi + yaklaşık satır sayısı.
 * @param {object} conn
 */
async function sybaseTables(conn) {
  const db = await sybaseManager(conn);
  const objects = await db.query(
    conn.id,
    `SELECT id, name, type FROM sysobjects
      WHERE type IN (char(85), char(86))
      ORDER BY name`,
    0,
  );
  // ASE 16'da sysindexes.rows yok; satır sayısı systabstats.rowcnt'tedir.
  // İstatistikler güncel değilse 0 dönebilir; bu durumda null gösterilir.
  const counts = await db.query(
    conn.id,
    `SELECT id, rowcnt FROM systabstats WHERE indid = 0`,
    0,
  );
  const rowById = new Map(
    counts.rows.map((r) => [Number(r.id), Number(r.rowcnt) > 0 ? Number(r.rowcnt) : null]),
  );

  return objects.rows.map((r) => ({
    name: String(r.name).trim(),
    type: String(r.type).trim() === 'V' ? 'view' : 'table',
    rowCount: rowById.get(Number(r.id)) ?? null,
  }));
}

/**
 * Sybase: tek tablonun kolonları, indeksleri ve örnek satırları.
 * @param {object} conn
 * @param {string} table
 */
async function sybaseTableDetail(conn, table) {
  const db = await sybaseManager(conn);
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

  let sample = { rows: [], columns: [] };
  let sampleError = null;
  try {
    sample = await db.query(conn.id, `SELECT TOP ${SAMPLE_LIMIT} * FROM [${table}]`, 0);
  } catch (e) {
    sampleError = e.message;
  }

  return {
    columns: cols.rows.map((c) => {
      const colid = Number(c.colid);
      const status = statusByCol.get(colid) || 0;
      return {
        name: String(c.column_name).trim(),
        type: formatType(c.type_name, c.length, c.precision, c.scale),
        nullable: String(c.is_nullable).toUpperCase() === 'YES',
        identity: (status & 128) !== 0,
        position: Number(c.ordinal_position) || colid,
      };
    }),
    indexes: idx.rows.map((i) => ({
      name: String(i.name || '').trim(),
      indid: Number(i.indid),
      keyCount: Number(i.keycnt) || 0,
      unique: (Number(i.status) & 2) !== 0,
      clustered: Number(i.indid) === 1,
    })),
    sample: { columns: sample.columns, rows: sample.rows, error: sampleError },
  };
}

/**
 * PostgreSQL: tablo listesi + yaklaşık satır sayısı.
 * @param {object} conn
 */
async function pgTables(conn) {
  const { withClient } = await import('../mcp/db/pg.mjs');
  return withClient(conn, async (client) => {
    const { rows } = await client.query(`
      SELECT c.relname AS name,
             CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END AS type,
             c.reltuples::bigint AS row_count
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       ORDER BY c.relname`);
    return rows.map((r) => ({
      name: r.name,
      type: r.type,
      rowCount: Number(r.row_count) >= 0 ? Number(r.row_count) : null,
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
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1 ORDER BY indexname`,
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
        name: i.indexname,
        indid: null,
        keyCount: null,
        unique: /UNIQUE/i.test(i.indexdef),
        clustered: false,
        definition: i.indexdef,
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
async function sybaseIdColumns(conn) {
  const db = await sybaseManager(conn);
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
      out.push({
        from: table,
        via: rel.via || null,
        to: rel.to,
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
  const out = [];
  const seen = new Set();
  for (const [table, cols] of columnsByTable) {
    for (const col of cols) {
      const upper = col.name.toUpperCase();
      // X_ID, X_OID veya XOID -> X tablosu var mı?
      const m = /^(.+?)(?:_)?(?:OID|ID)$/.exec(upper);
      if (!m) continue;
      const candidate = m[1].replace(/_$/, '');
      if (!candidate || !names.has(candidate) || candidate === table.toUpperCase()) continue;
      const key = `${table}|${upper}|${candidate}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        from: table,
        via: col.name,
        to: candidate,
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
 * @param {string} connectionName
 */
export async function getSchema(connectionName) {
  const cached = tableCache.get(connectionName);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);

  const tables = conn.type === 'sybase' ? await sybaseTables(conn) : await pgTables(conn);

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
    const live = conn.type === 'sybase' ? await sybaseIdColumns(conn) : await pgIdColumns(conn);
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
  const predictions = inferredRelations(tables, columnsByTable);

  const data = {
    connection: connectionName,
    type: conn.type,
    environment: conn.environment || env || null,
    generatedAt: new Date().toISOString(),
    schemaYaml: schemaYamlPath(),
    schemaYamlFound: Boolean(db),
    commonPrimaryKey: doc?.common_primary_key || [],
    businessKeys: doc?.business_keys || {},
    tables: tables.map((t) => {
      const def = documented[t.name];
      return {
        ...t,
        documented: Boolean(def),
        description: def?.description || null,
        primaryKey: def?.primary_key || null,
      };
    }),
    relations,
    predictions,
  };

  tableCache.set(connectionName, { at: Date.now(), data });
  return data;
}

/**
 * Tek tablo detayı (kolonlar, indeksler, örnek veri) — önbellekli.
 * @param {string} connectionName
 * @param {string} table
 */
export async function getTableDetail(connectionName, table) {
  const key = `${connectionName}::${table}`;
  const cached = detailCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);

  const detail = conn.type === 'sybase'
    ? await sybaseTableDetail(conn, table)
    : await pgTableDetail(conn, table);

  const { db } = yamlForConnection(connectionName, conn);
  const def = db?.tables?.[table] || null;

  const data = {
    connection: connectionName,
    table,
    documented: Boolean(def),
    description: def?.description || null,
    primaryKey: def?.primary_key || null,
    yamlColumns: def?.columns || null,
    relations: (def?.relationships || []).map((r) => ({
      via: r.via || null,
      to: r.to,
      confidence: r.confidence || 'low',
      source: r.source || 'tentative',
      note: r.note || null,
      kind: r.source === 'verified' && r.confidence === 'high' ? 'verified' : 'prediction',
    })),
    ...detail,
  };

  detailCache.set(key, { at: Date.now(), data });
  return data;
}

/** Önbelleği temizler (Yenile düğmesi). */
export function clearSchemaCache(connectionName) {
  if (!connectionName) {
    tableCache.clear();
    detailCache.clear();
    return;
  }
  tableCache.delete(connectionName);
  for (const k of detailCache.keys()) {
    if (k.startsWith(`${connectionName}::`)) detailCache.delete(k);
  }
}
