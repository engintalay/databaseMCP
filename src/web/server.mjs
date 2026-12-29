#!/usr/bin/env node
/**
 * databaseMCP — yerel web arayüzü.
 *
 * Amaç: MCP istemcisi olmadan, tarayıcıdan sorgu çalıştırmak ve son sorgunun
 * HAM servis (sürücü) sonucunu bir "Debug" düğmesiyle görmek.
 *
 * Uçlar:
 *   GET  /                  -> arayüz (public/index.html)
 *   GET  /api/connections   -> bağlantı listesi
 *   POST /api/connections   -> bağlantı ekle/güncelle (şifre şifreli saklanır)
 *   DELETE /api/connections/:name -> bağlantı sil
 *   POST /api/connections/test    -> bağlantıyı test et (ping)
 *   GET  /api/databases     -> sunucudaki veritabanları (?connection=X)
 *   GET  /api/schema        -> tablolar + ilişkiler (?connection=X&database=Y[&rowCounts=1])
 *   GET  /api/table         -> tablo detayı (?connection=X&database=Y&table=Z)
 *   GET  /api/table-row-count -> tek tablonun yaklaşık satır sayısı (sp_spaceused / reltuples)
 *   POST /api/schema/refresh-> şema önbelleğini temizler
 *   POST /api/schema/sync   -> canlı metadata'yı şema YAML'ına yazar
 *   POST /api/query         -> { connection, database, query } çalıştırır (debug)
 *   GET  /api/debug/last    -> son sorgunun ham JSON kaydı
 *   GET  /api/about         -> uygulama bilgisi (sürüm, GitHub)
 *
 * Güvenlik: varsayılan olarak yalnızca 127.0.0.1'e bağlanır.
 * Ortam değişkenleri: PORT (varsayılan 7788), HOST (varsayılan 127.0.0.1).
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  resolveConnection,
  defaultCharset,
  saveConnection,
  deleteConnection,
  testConnection,
} from '../config.mjs';
import {
  getSchema,
  getTableDetail,
  getTableRowCount,
  wantsRowCounts,
  clearSchemaCache,
  listDatabases,
  yamlForConnection,
  loadSchemaYaml,
  deriveSchemaFromDbname,
  syncSchema,
  syncBindings,
} from './schema.mjs';
import { generateSql, buildCustomSql, parseSqlAliases, analyzeSybasePlan, analyzePgPlan, suggestForError } from './sqlgen.mjs';
import { addRelation, deleteRelation, updateRelation, findNewDetectedRelations, parseJoinRelations } from './relations.mjs';
import { recordTrace, getTrace, clearTrace } from '../trace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const PORT = Number(process.env.PORT) || 7788;
// LAN erişimi için tüm arabirimlerde dinle (HOST env ile daraltılabilir, örn. 127.0.0.1).
const HOST = process.env.HOST || '0.0.0.0';

const GITHUB_URL = 'https://github.com/engintalay/databaseMCP';

// Son sorgunun tam kaydı (ham sürücü çıktısı dahil) — oturum belleğinde.
let lastQuery = null;

// Web istekleri arasında Sybase Java köprüsünü yeniden kullan. Her istekte
// yeni SybaseManager açıp kapatmak her sorguda yeni JVM başlatır (~1-3 sn).
const webSybaseManagers = new Map();

async function getWebSybaseManager(conn, dbName) {
  const key = `${conn.id || conn.name || conn.host}::${dbName || ''}`;
  let db = webSybaseManagers.get(key);
  if (!db) {
    const { SybaseManager } = await import('../mcp/db/sybase.mjs');
    db = new SybaseManager([{ ...conn, dbname: dbName, name: conn.id }]);
    webSybaseManagers.set(key, db);
  }
  return db;
}

function closeWebSybaseManagers() {
  for (const db of webSybaseManagers.values()) {
    try {
      db.close?.();
    } catch {
      /* yut */
    }
  }
  webSybaseManagers.clear();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error('İstek gövdesi çok büyük (5 MB sınırı).'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Geçersiz JSON gövdesi.'));
      }
    });
    req.on('error', reject);
  });
}

function listConnections() {
  const { connections } = loadConfig();
  return Object.entries(connections).map(([name, c]) => ({
    name,
    id: c.id,
    type: c.type,
    environment: c.environment || null,
    host: c.host,
    port: c.port,
    database: c.database || c.dbname || null,
    username: c.username || c.user || null,
    charset: c.charset || defaultCharset(c.type),
    hasPassword: typeof c.password === 'string' && c.password !== '',
  }));
}

/**
 * Verilen tabloların kolon/tip/indeks bilgisini toplar. SQL üretiminde
 * ilişki kolonlarının gerçekten var olduğunu doğrulamak için kullanılır.
 */
async function fetchTableMeta(connection, database, tableNames, cap = 40) {
  const columnsByTable = {};
  const typesByTable = {};
  const indexesByTable = {};
  const names = [...new Set((tableNames || []).map((t) => String(t)))].slice(0, cap);
  for (const t of names) {
    try {
      const detail = await getTableDetail(connection, t, database);
      const key = detail.table || t;
      columnsByTable[key] = (detail.columns || []).map((c) => c.name);
      typesByTable[key] = Object.fromEntries(
        (detail.columns || []).map((c) => [String(c.name).toUpperCase(), c.type || '']),
      );
      indexesByTable[key] = (detail.indexes || []).map((i) => ({
        name: i.name,
        columns: i.columns || [],
      }));
    } catch {
      columnsByTable[t] = [];
      typesByTable[t] = {};
      indexesByTable[t] = [];
    }
  }
  return { columnsByTable, typesByTable, indexesByTable };
}

/**
 * Şema YAML dosyasındaki kolon/tip/indeks bilgisini SQL üretimi için toplar.
 * Canlı bağlantı gerektirmez; yalnızca izin verilen (aktif) tabloları alır.
 */
function yamlTableMeta(connection, allowedNames, database = null) {
  const columnsByTable = {};
  const typesByTable = {};
  const indexesByTable = {};
  const { connections } = loadConfig();
  const raw = connections[connection];
  if (!raw) return { columnsByTable, typesByTable, indexesByTable };
  const conn = resolveConnection(raw);
  const allowedList = allowedNames ? [...allowedNames].map((n) => String(n)) : null;
  const allowed = allowedList
    ? new Set(allowedList.map((n) => n.toUpperCase()))
    : null;
  const addMeta = (keyName, def) => {
    const cols = def?.columns || {};
    columnsByTable[keyName] = Object.keys(cols);
    typesByTable[keyName] = Object.fromEntries(
      Object.entries(cols).map(([c, cd]) => [String(c).toUpperCase(), cd?.type || '']),
    );
    indexesByTable[keyName] = (def?.indexes || []).map((i) => ({
      name: i.name,
      columns: i.columns || [],
    }));
  };
  // Yerel şema (seçili VT'ye göre çözülür).
  const { db } = yamlForConnection(connection, conn, database);
  const tables = db?.tables || {};
  for (const [name, def] of Object.entries(tables)) {
    if (String(name).startsWith('_')) continue;
    if (allowed && !allowed.has(name.toUpperCase())) continue;
    addMeta(name, def);
  }
  // Dış (VT..TABLO) tablolar: ilgili VT şemasından meta çözülür.
  if (allowedList) {
    for (const full of allowedList) {
      if (!full.includes('..')) continue;
      const [vt, tbl] = full.split('..');
      const schemaName = deriveSchemaFromDbname(vt);
      if (!schemaName) continue;
      const extDb = loadSchemaYaml(schemaName);
      const extTables = extDb?.tables || {};
      const found = Object.keys(extTables).find(
        (n) => n.toUpperCase() === String(tbl).toUpperCase(),
      );
      if (found) addMeta(full, extTables[found]);
    }
  }
  return { columnsByTable, typesByTable, indexesByTable };
}

/**
 * SQL üretimi için tablo adını çözer: yerel tablo seçili şemadan, dış tablo
 * (`VT..TABLO`) ilgili VT şemasından doğrulanır. Bulunamazsa null.
 */
function resolveGenTable(names, raw) {
  const t = String(raw || '').trim();
  if (!t) return null;
  if (t.includes('..')) {
    const [vt, tbl] = t.split('..');
    const schemaName = deriveSchemaFromDbname(vt);
    if (!schemaName) return null;
    const extDb = loadSchemaYaml(schemaName);
    const extTables = extDb?.tables || {};
    const found = Object.keys(extTables).find(
      (n) => n.toUpperCase() === String(tbl).toUpperCase(),
    );
    return found ? `${String(vt).toUpperCase()}..${found}` : null;
  }
  return names.get(t.toUpperCase()) || null;
}

/**
 * İlişki grafiğinde başlangıç tablolarından <depth> adım içindeki tabloları döndürür
 * (kolon doğrulaması için meta çekilecek küme).
 */
function neighborsWithin(startTables, edgeLists, depth = 2, cap = 40) {
  const nameByUpper = new Map();
  const adj = new Map();
  const reg = (n) => {
    const k = String(n).toUpperCase();
    if (!nameByUpper.has(k)) nameByUpper.set(k, String(n));
    return k;
  };
  const add = (a, b) => {
    const ka = reg(a);
    const kb = reg(b);
    if (!adj.has(ka)) adj.set(ka, []);
    adj.get(ka).push(kb);
  };
  for (const list of edgeLists) {
    for (const r of list || []) {
      if (r?.from && r?.to) { add(r.from, r.to); add(r.to, r.from); }
    }
  }
  const seen = new Set((startTables || []).map((t) => reg(t)));
  let frontier = [...seen];
  for (let d = 0; d < depth && seen.size < cap; d += 1) {
    const next = [];
    for (const f of frontier) {
      for (const nb of adj.get(f) || []) {
        if (!seen.has(nb)) { seen.add(nb); next.push(nb); }
        if (seen.size >= cap) break;
      }
    }
    frontier = next;
  }
  return [...seen].map((k) => nameByUpper.get(k) || k);
}

/**
 * Sorguyu çalıştırır ve ham sürücü çıktısını da döndürür.
 * SELECT/WITH -> query (satırlar), diğerleri -> execute (yazma/DDL).
 */
async function runQuery({ connection, database, query }) {
  const { connections } = loadConfig();

  if (!connection) throw new Error('Bağlantı seçilmedi.');
  if (!connections[connection]) throw new Error(`Bağlantı bulunamadı: ${connection}`);
  if (!query || !String(query).trim()) throw new Error('Sorgu boş.');

  const conn = resolveConnection(connections[connection]);
  const dbName = database || conn.dbname || null;
  const isSelect = /^\s*(select|with)\b/i.test(String(query));
  const startedAt = Date.now();

  let result;
  try {
    if (conn.type === 'sybase') {
      // Bağlantı başına önbelleklenen yönetici: Java köprüsü/havuz istekler
      // arasında yeniden kullanılır (her sorguda yeni JVM başlatılmaz).
      const db = await getWebSybaseManager(conn, dbName);
      result = isSelect
        ? await db.query(conn.id, query, 0, { debug: true })
        : await db.execute(conn.id, query, { debug: true });
    } else if (conn.type === 'pg') {
      const { PgManager } = await import('../mcp/db/pg.mjs');
      const db = new PgManager({ ...conn, database: dbName });
      await db.connect();
      try {
        result = isSelect
          ? await db.query(query, 0, { debug: true })
          : await db.execute(query, { debug: true });
      } finally {
        await db.disconnect();
      }
    } else {
      throw new Error(`Desteklenmeyen VT tipi: ${conn.type}`);
    }
  } catch (err) {
    recordTrace({
      kind: 'query',
      op: isSelect ? 'select' : 'execute',
      connection,
      database: dbName,
      type: conn.type,
      durationMs: Date.now() - startedAt,
      success: false,
      error: err?.message || String(err),
      sql: query,
    });
    throw err;
  }

  const raw = result?.debug?.raw ?? null;
  const columns =
    result?.columns ||
    (Array.isArray(result?.debug?.fields) ? result.debug.fields.map((f) => f.name) : []) ||
    (Array.isArray(result?.rows) && result.rows[0] ? Object.keys(result.rows[0]) : []);

  const durationMs = Date.now() - startedAt;
  const rowCount = result?.rowCount ?? (Array.isArray(result?.rows) ? result.rows.length : 0);
  recordTrace({
    kind: 'query',
    op: isSelect ? 'select' : 'execute',
    connection,
    database: dbName,
    type: conn.type,
    durationMs,
    success: true,
    rowCount,
    sql: query,
  });

  return {
    timestamp: new Date().toISOString(),
    connection,
    connectionId: conn.id,
    type: conn.type,
    database: dbName,
    query,
    executedSql: result?.debug?.executedSql ?? query,
    durationMs,
    success: true,
    rowCount,
    columns,
    rows: result?.rows ?? [],
    // GO ile ayrılmış çoklu sorguda tüm result setler (varsa).
    resultSets: result?.resultSets ?? null,
    // Ham servis (sürücü) sonucu — Debug düğmesinin gösterdiği veri.
    raw,
  };
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);

  // Dizin dışına çıkmayı engelle.
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bulunamadı');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  try {
    if (pathname === '/api/connections' && req.method === 'GET') {
      return sendJson(res, 200, { connections: listConnections() });
    }

    if (pathname === '/api/connections' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const saved = saveConnection(body);
        try { syncBindings(); } catch { /* binding güncellemesi bağlantı kaydını engellemez */ }
        clearSchemaCache();
        closeWebSybaseManagers();
        return sendJson(res, 200, { ok: true, connection: saved });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/connections/test' && req.method === 'POST') {
      const startedAt = Date.now();
      let body = {};
      try {
        body = await readBody(req);
        const out = await testConnection(body);
        recordTrace({
          kind: 'test',
          op: 'connection-test',
          connection: body?.name || body?.connection || null,
          type: body?.type || null,
          durationMs: Date.now() - startedAt,
          success: out?.ok !== false,
          error: out?.ok === false ? out?.error || 'Bağlantı testi başarısız' : null,
        });
        return sendJson(res, 200, out);
      } catch (err) {
        recordTrace({
          kind: 'test',
          op: 'connection-test',
          connection: body?.name || body?.connection || null,
          type: body?.type || null,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
        });
        return sendJson(res, 200, { ok: false, error: err?.message || String(err) });
      }
    }

    if (pathname.startsWith('/api/connections/') && req.method === 'DELETE') {
      const name = decodeURIComponent(pathname.slice('/api/connections/'.length));
      try {
        const out = deleteConnection(name);
        try { syncBindings(); } catch { /* binding güncellemesi silmeyi engellemez */ }
        clearSchemaCache();
        closeWebSybaseManagers();
        return sendJson(res, 200, out);
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/databases' && req.method === 'GET') {
      const connection = url.searchParams.get('connection');
      if (!connection) return sendJson(res, 400, { error: 'connection parametresi gerekli.' });
      try {
        return sendJson(res, 200, await listDatabases(connection));
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/schema' && req.method === 'GET') {
      const connection = url.searchParams.get('connection');
      const database = url.searchParams.get('database');
      if (!connection) return sendJson(res, 400, { error: 'connection parametresi gerekli.' });
      // Satır sayıları varsayılan olarak çekilmez; yalnızca açık istekle.
      const includeRowCounts = wantsRowCounts(
        url.searchParams.get('rowCounts') ?? url.searchParams.get('includeRowCounts'),
      );
      const includeBackups = wantsRowCounts(url.searchParams.get('includeBackups'));
      const includeStale = wantsRowCounts(url.searchParams.get('includeStale'));
      const offline = wantsRowCounts(url.searchParams.get('offline'));
      const startedAt = Date.now();
      try {
        const schema = await getSchema(connection, database, {
          includeRowCounts, includeBackups, includeStale, offline,
        });
        recordTrace({
          kind: 'schema',
          op: 'get-schema',
          connection,
          database,
          durationMs: Date.now() - startedAt,
          success: true,
          rowCount: Array.isArray(schema?.tables) ? schema.tables.length : null,
          meta: { includeRowCounts },
        });
        return sendJson(res, 200, schema);
      } catch (err) {
        recordTrace({
          kind: 'schema',
          op: 'get-schema',
          connection,
          database,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
        });
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/table' && req.method === 'GET') {
      const connection = url.searchParams.get('connection');
      const table = url.searchParams.get('table');
      const database = url.searchParams.get('database');
      if (!connection || !table) {
        return sendJson(res, 400, { error: 'connection ve table parametreleri gerekli.' });
      }
      const startedAt = Date.now();
      try {
        const detail = await getTableDetail(connection, table, database);
        recordTrace({
          kind: 'table',
          op: 'get-table',
          connection,
          database,
          durationMs: Date.now() - startedAt,
          success: true,
          meta: { table },
        });
        return sendJson(res, 200, detail);
      } catch (err) {
        recordTrace({
          kind: 'table',
          op: 'get-table',
          connection,
          database,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
          meta: { table },
        });
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    // Tek tablonun yaklaşık satır sayısı — yalnızca açık istekle.
    // Sybase: sp_spaceused; PG: pg_class.reltuples. COUNT(*) çalıştırılmaz.
    if (pathname === '/api/table-row-count' && req.method === 'GET') {
      const connection = url.searchParams.get('connection');
      const table = url.searchParams.get('table');
      const database = url.searchParams.get('database');
      if (!connection || !table) {
        return sendJson(res, 400, { error: 'connection ve table parametreleri gerekli.' });
      }
      const startedAt = Date.now();
      try {
        const result = await getTableRowCount(connection, table, database);
        recordTrace({
          kind: 'table',
          op: 'row-count',
          connection,
          database: result.database,
          type: result.type,
          durationMs: Date.now() - startedAt,
          success: !result.error,
          rowCount: result.rowCount,
          error: result.error || undefined,
          meta: { table, source: result.rowCountSource },
        });
        return sendJson(res, 200, result);
      } catch (err) {
        recordTrace({
          kind: 'table',
          op: 'row-count',
          connection,
          database,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
          meta: { table },
        });
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/relations' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const saved = addRelation(body);
        return sendJson(res, 200, { ok: true, relation: saved });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/relations/update' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const saved = updateRelation(body);
        return sendJson(res, 200, { ok: true, relation: saved });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/relations/delete' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const result = deleteRelation(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/relations/scan' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const sql = String(body?.query || '').trim();
        const connection = String(body?.connection || '').trim();
        if (!connection) return sendJson(res, 400, { error: 'connection gerekli.' });
        if (!sql) return sendJson(res, 400, { error: 'Sorgu (query) gerekli.' });

        // Toplu kayıt yok: bulunan ilişkiler yalnızca döndürülür; arayüz
        // her birini düzenlenebilir taslak olarak gösterip tek tek ekletir.
        const rawFound = parseJoinRelations(sql);
        if (!rawFound.length) {
          return sendJson(res, 200, { ok: true, found: [], saved: [], message: 'Sorguda JOIN ilişkisi bulunamadı.' });
        }
        // Çapraz VT referansı (`VT..TABLO`) dış tablodur; yerel tablo `from` olur.
        const isExternal = (name) => String(name || '').includes('.');
        const found = rawFound.map((r) => {
          if (isExternal(r.from) && !isExternal(r.to)) {
            return {
              from: r.to,
              to: r.from,
              pairs: r.pairs.map((p) => ({ from: p.to, to: p.from })),
            };
          }
          return r;
        });
        // Şemada tanımlı olmayan yerel tablolar ilişki kaydını engeller; kullanıcıya bildir.
        let missingTables = [];
        try {
          const schema = await getSchema(connection, body?.database || null, { offline: true });
          const known = new Set((schema.tables || []).map((t) => String(t.name).toUpperCase()));
          const missing = new Set();
          for (const r of found) {
            if (!isExternal(r.from) && !known.has(String(r.from).toUpperCase())) missing.add(r.from);
            if (!isExternal(r.to) && !known.has(String(r.to).toUpperCase())) missing.add(r.to);
          }
          missingTables = [...missing];
        } catch {
          /* şema okunamazsa tarama yine döner */
        }
        return sendJson(res, 200, { ok: true, found, saved: [], missingTables });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    // AI'sız deterministik SQL üretimi: schema ilişkileri + tahminlerden türetir.
    if (pathname === '/api/sqlgen' && req.method === 'POST') {
      const startedAt = Date.now();
      let traceBody = {};
      try {
        const body = await readBody(req);
        traceBody = body;
        const connection = String(body?.connection || '').trim();
        const table = String(body?.table || '').trim();
        if (!connection) return sendJson(res, 400, { error: 'connection gerekli.' });
        if (!table) return sendJson(res, 400, { error: 'table gerekli.' });

        const schema = await getSchema(connection, body?.database || null, { offline: true });
        if (schema.unbound) {
          return sendJson(res, 400, { error: schema.warning || `Bağlantı bir şemaya bağlı değil: ${connection}` });
        }
        const names = new Map(
          (schema.tables || []).map((t) => [String(t.name).toUpperCase(), t.name]),
        );
        const canonical = resolveGenTable(names, table);
        if (!canonical) {
          return sendJson(res, 400, { error: `Tablo bu veritabanında bulunamadı: ${table}` });
        }
        const isExternal = (n) => String(n || '').includes('..');
        const inDb = (n) => isExternal(n) || names.has(String(n).toUpperCase());
        const relations = (schema.relations || []).filter(
          (r) => inDb(r.from) && inDb(r.to) && !r.targetMissing,
        );
        const predictions = (schema.predictions || []).filter(
          (r) => inDb(r.from) && inDb(r.to),
        );
        // Kolon doğrulaması: şema YAML'ındaki kolonlar (canlı bağlantı gerekmez).
        const meta = yamlTableMeta(connection, [...names.values(), canonical], body?.database || null);
        const result = generateSql({
          table: canonical,
          relations,
          predictions,
          depth: body?.depth,
          includePredictions: Boolean(body?.includePredictions),
          limit: body?.limit,
          maxJoins: body?.maxJoins,
          joinType: body?.joinType,
          columnsByTable: meta.columnsByTable,
        });
        recordTrace({
          kind: 'sqlgen',
          op: 'generate',
          connection,
          database: body?.database || null,
          durationMs: Date.now() - startedAt,
          success: true,
          meta: { table: canonical, depth: body?.depth ?? null },
        });
        return sendJson(res, 200, { ok: true, ...result, table: canonical });
      } catch (err) {
        recordTrace({
          kind: 'sqlgen',
          op: 'generate',
          connection: traceBody?.connection || null,
          database: traceBody?.database || null,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
        });
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    // Dinamik SQL: seçilen tabloları grafikte bağlar, kriter + indeks ipuçlarıyla üretir.
    if (pathname === '/api/sqlgen/custom' && req.method === 'POST') {
      const startedAt = Date.now();
      let traceBody = {};
      try {
        const body = await readBody(req);
        traceBody = body;
        const connection = String(body?.connection || '').trim();
        if (!connection) return sendJson(res, 400, { error: 'connection gerekli.' });
        const rawTables = Array.isArray(body?.tables) ? body.tables : [];
        if (!rawTables.length) return sendJson(res, 400, { error: 'tables gerekli (en az bir tablo).' });

        const database = body?.database || null;
        const schema = await getSchema(connection, database, { offline: true });
        if (schema.unbound) {
          return sendJson(res, 400, { error: schema.warning || `Bağlantı bir şemaya bağlı değil: ${connection}` });
        }
        const names = new Map(
          (schema.tables || []).map((t) => [String(t.name).toUpperCase(), t.name]),
        );
        const tables = [];
        for (const t of rawTables) {
          const c = resolveGenTable(names, t);
          if (!c) return sendJson(res, 400, { error: `Tablo bu veritabanında bulunamadı: ${t}` });
          if (!tables.includes(c)) tables.push(c);
        }
        const isExternal = (n) => String(n || '').includes('..');
        const inDb = (n) => isExternal(n) || names.has(String(n).toUpperCase());
        const relations = (schema.relations || []).filter(
          (r) => inDb(r.from) && inDb(r.to) && !r.targetMissing,
        );
        const predictions = (schema.predictions || []).filter(
          (r) => inDb(r.from) && inDb(r.to),
        );

        const manualRelations = (Array.isArray(body?.manualRelations) ? body.manualRelations : [])
          .map((r) => {
            const from = String(r?.from || '').trim();
            const to = String(r?.to || '').trim();
            if (!from || !to) return null;
            if (!inDb(from) || !inDb(to)) return null;
            let pairs = [];
            if (Array.isArray(r.pairs)) {
              pairs = r.pairs
                .map((p) => ({ from: String(p?.from || '').trim(), to: String(p?.to || p?.from || '').trim() }))
                .filter((p) => p.from && p.to);
            } else if (r.via) {
              pairs = [{ from: String(r.via), to: String(r.toVia || r.via) }];
            }
            return pairs.length ? { from, to, pairs } : null;
          })
          .filter(Boolean);

        // Kolon doğrulaması: şema YAML'ındaki kolon/tip/indeks bilgisi.
        const { columnsByTable, indexesByTable, typesByTable } = yamlTableMeta(
          connection, [...names.values(), ...tables], database,
        );

        const result = buildCustomSql({
          tables,
          criteria: body?.criteria || {},
          relations,
          predictions,
          manualRelations,
          includePredictions: body?.includePredictions !== false,
          limit: body?.limit,
          columnsByTable,
          indexesByTable,
          typesByTable,
          joinType: body?.joinType,
          joinTypesByTable: body?.joinTypesByTable || {},
        });
        recordTrace({
          kind: 'sqlgen',
          op: 'generate-custom',
          connection,
          database,
          durationMs: Date.now() - startedAt,
          success: true,
          meta: { tables },
        });
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        recordTrace({
          kind: 'sqlgen',
          op: 'generate-custom',
          connection: traceBody?.connection || null,
          database: traceBody?.database || null,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
        });
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    // Query plan testi: SELECT'i çalıştırmadan planı alır, tarama/indeks analizi yapar.
    if (pathname === '/api/plan' && req.method === 'POST') {
      let planSql = '';
      const planStartedAt = Date.now();
      try {
        const body = await readBody(req);
        const connection = String(body?.connection || '').trim();
        const sql = String(body?.sql || '').trim();
        planSql = sql;
        if (!connection) return sendJson(res, 400, { error: 'connection gerekli.' });
        if (!sql) return sendJson(res, 400, { error: 'sql gerekli.' });
        if (!/^\s*(--.*\n|\/\*[\s\S]*?\*\/)*\s*(select|with)\b/i.test(sql)) {
          return sendJson(res, 400, { error: 'Plan testi yalnızca SELECT sorguları için.' });
        }

        const { connections } = loadConfig();
        const rawConn = connections[connection];
        if (!rawConn) return sendJson(res, 400, { error: `Bağlantı bulunamadı: ${connection}` });
        const conn = resolveConnection(rawConn);
        const database = body?.database || null;
        // Satır sayıları plan analizinde ZORUNLUDUR: COUNT(*) çalıştırılmaz,
        // yalnızca katalog/SP tahmini (Sybase sp_spaceused, PG reltuples) alınır.
        const includeRowCounts = true;

        let schema = { tables: [] };
        try { schema = await getSchema(connection, database); } catch { /* meta olmadan devam */ }
        const rowCountByName = new Map(
          (schema.tables || []).map((t) => [String(t.name).toUpperCase(), t.rowCount]),
        );

        // FROM/JOIN tablolarını VT önekiyle birlikte çıkar (VT..TABLO / VT.Sahip.TABLO).
        const refs = new Map();
        {
          const reRef = /\b(?:from|join)\s+((?:\[[^\]]+\]|[A-Za-z_][\w$#]*)(?:\.(?:\[[^\]]+\]|[A-Za-z_][\w$#]*)?)*)/gi;
          let rm;
          while ((rm = reRef.exec(sql))) {
            const raw = rm[1];
            const segs = raw.split('.').map((s) => s.replace(/^\[|\]$/g, '')).filter(Boolean);
            const table = segs[segs.length - 1];
            if (!table) continue;
            const vt = (segs.length >= 3 || raw.includes('..')) ? segs[0] : null;
            const key = table.toUpperCase();
            if (!refs.has(key)) refs.set(key, { table, database: vt || database || null });
          }
        }
        const refTables = [...refs.values()].slice(0, 12);
        const metaByTable = {};
        for (const { table: t, database: tDb } of refTables) {
          const meta = { rowCount: rowCountByName.get(String(t).toUpperCase()) ?? null, columns: [], indexes: [] };
          if (meta.rowCount == null) {
            try {
              const rc = await getTableRowCount(connection, t, tDb);
              meta.rowCount = rc.rowCount;
            } catch { /* tahmin alınamazsa null kalır */ }
          }
          try {
            const detail = await getTableDetail(connection, t, tDb);
            meta.columns = (detail.columns || []).map((c) => c.name);
            meta.indexes = (detail.indexes || []).map((i) => ({
              name: i.name,
              columns: i.columns || [],
              unique: Boolean(i.unique),
            }));
          } catch { /* tablo detayı alınamazsa meta boş kalır */ }
          metaByTable[t] = meta;
          metaByTable[String(t).toUpperCase()] = meta;
        }

        let plan = '';
        if (conn.type === 'sybase') {
          const dbName = database || conn.dbname || null;
          const db = await getWebSybaseManager(conn, dbName);
          const r = await db.showPlan(conn.id, sql);
          plan = r.plan || '';
          const analysis = analyzeSybasePlan(plan, sql, metaByTable);
          recordTrace({
            kind: 'plan',
            op: 'showplan',
            connection,
            database: dbName,
            type: 'sybase',
            durationMs: Date.now() - planStartedAt,
            success: true,
            sql,
            meta: { includeRowCounts },
          });
          return sendJson(res, 200, { ok: true, type: 'sybase', plan, analysis });
        }

        if (conn.type === 'pg') {
          const { PgManager } = await import('../mcp/db/pg.mjs');
          const dbName = database || conn.dbname || null;
          const db = new PgManager({ ...conn, database: dbName });
          await db.connect();
          try {
            const r = await db.query(`EXPLAIN ${sql.replace(/;+\s*$/, '')}`, 0);
            plan = (r.rows || []).map((row) => row['QUERY PLAN'] ?? Object.values(row)[0] ?? '').join('\n');
          } finally {
            await db.disconnect();
          }
          const analysis = analyzePgPlan(plan, sql, metaByTable);
          recordTrace({
            kind: 'plan',
            op: 'explain',
            connection,
            database: dbName,
            type: 'pg',
            durationMs: Date.now() - planStartedAt,
            success: true,
            sql,
            meta: { includeRowCounts },
          });
          return sendJson(res, 200, { ok: true, type: 'pg', plan, analysis });
        }

        return sendJson(res, 400, { error: `Desteklenmeyen VT tipi: ${conn.type}` });
      } catch (err) {
        const message = err?.message || String(err);
        recordTrace({
          kind: 'plan',
          op: 'plan',
          connection: null,
          durationMs: Date.now() - planStartedAt,
          success: false,
          error: message,
          sql: planSql,
        });
        let suggestion = null;
        try {
          suggestion = suggestForError(message, planSql);
        } catch { /* yut */ }
        return sendJson(res, 200, { ok: false, type: null, plan: '', analysis: null, error: message, suggestion });
      }
    }

    if (pathname === '/api/schema/refresh' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      clearSchemaCache(body?.connection || null, body?.database || null);
      return sendJson(res, 200, { ok: true });
    }

    // Canlı DB metadata'sını (tablo/kolon/PK) şema YAML dosyasına yazar.
    // connection verilmezse tüm bağlantılar senkronize edilir.
    if (pathname === '/api/schema/sync' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const connection = String(body?.connection || '').trim();
      const database = body?.database ? String(body.database) : null;
      const startedAt = Date.now();
      try {
        const names = connection
          ? [connection]
          : Object.keys(loadConfig().connections || {});
        const results = [];
        for (const name of names) {
          try {
            results.push(await syncSchema(name, database));
          } catch (err) {
            results.push({ connection: name, error: err?.message || String(err) });
          }
        }
        const failed = results.filter((r) => r.error);
        recordTrace({
          kind: 'schema',
          op: 'sync-schema',
          connection: connection || null,
          database,
          durationMs: Date.now() - startedAt,
          success: failed.length === 0,
          meta: { count: results.length, failed: failed.length },
        });
        if (connection && failed.length) {
          return sendJson(res, 500, { error: failed[0].error, results });
        }
        return sendJson(res, 200, { ok: failed.length === 0, results });
      } catch (err) {
        recordTrace({
          kind: 'schema',
          op: 'sync-schema',
          connection: connection || null,
          database,
          durationMs: Date.now() - startedAt,
          success: false,
          error: err?.message || String(err),
        });
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/about' && req.method === 'GET') {
      return sendJson(res, 200, {
        name: 'databaseMCP',
        version: PKG.version,
        description: PKG.description,
        github: GITHUB_URL,
        license: PKG.license,
        node: process.version,
      });
    }

    if (pathname === '/api/trace' && req.method === 'GET') {
      return sendJson(res, 200, getTrace({
        limit: url.searchParams.get('limit'),
        sinceId: url.searchParams.get('sinceId'),
        kind: url.searchParams.get('kind'),
        connection: url.searchParams.get('connection'),
        errorsOnly: url.searchParams.get('errorsOnly'),
        q: url.searchParams.get('q'),
      }));
    }

    if (pathname === '/api/trace/clear' && req.method === 'POST') {
      return sendJson(res, 200, clearTrace());
    }

    if (pathname === '/api/debug/last' && req.method === 'GET') {
      if (!lastQuery) {
        return sendJson(res, 404, { error: 'Henüz çalıştırılmış bir sorgu yok.' });
      }
      return sendJson(res, 200, lastQuery);
    }

    if (pathname === '/api/query' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        lastQuery = await runQuery(body);
        // JOIN eşleşmelerini tespit et ama KAYDETME: arayüz her birini
        // düzenlenebilir taslak olarak gösterip tek tek ekletir.
        try {
          lastQuery.detectedRelations = findNewDetectedRelations({
            connection: body?.connection,
            sql: body?.query,
            database: body?.database || null,
          });
        } catch {
          lastQuery.detectedRelations = [];
        }
        return sendJson(res, 200, lastQuery);
      } catch (err) {
        lastQuery = {
          timestamp: new Date().toISOString(),
          connection: body?.connection ?? null,
          query: body?.query ?? null,
          success: false,
          error: { name: err?.name, message: err?.message, stack: err?.stack },
        };
        return sendJson(res, 500, lastQuery);
      }
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: `Bilinmeyen uç: ${pathname}` });
    }

    return serveStatic(req, res, pathname);
  } catch (err) {
    return sendJson(res, 500, { error: err?.message || String(err) });
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`databaseMCP web arayüzü: http://${HOST}:${PORT}\n`);
});

/**
 * Periyodik şema senkronizasyonu: 24 saatte bir binding + canlı metadata.
 * DATABASEMCP_SCHEMA_SYNC_MS ile ayarlanır; 0/negatif = kapalı.
 */
const SCHEMA_SYNC_MS = process.env.DATABASEMCP_SCHEMA_SYNC_MS !== undefined
  ? Number(process.env.DATABASEMCP_SCHEMA_SYNC_MS)
  : 24 * 60 * 60 * 1000;
let schemaSyncTimer = null;

async function runSchemaSync() {
  try { syncBindings(); } catch { /* yut */ }
  const { connections } = loadConfig();
  for (const name of Object.keys(connections)) {
    try {
      await syncSchema(name);
    } catch {
      /* tek bağlantı hatası diğerlerini durdurmaz */
    }
  }
}

if (Number.isFinite(SCHEMA_SYNC_MS) && SCHEMA_SYNC_MS > 0) {
  schemaSyncTimer = setInterval(() => {
    runSchemaSync().catch(() => { /* yut */ });
  }, SCHEMA_SYNC_MS);
  schemaSyncTimer.unref?.();
}

/**
 * Kapanışta Sybase Java köprüsü çocuk süreçlerini de sonlandır. Aksi hâlde
 * yetim `java -jar JavaSybaseLink.jar` süreçleri birikir ve sonraki
 * başlatmalarda "Connection is already closed" (JZ0C0) hatalarına yol açar.
 */
function killChildBridges() {
  try {
    spawnSync('pkill', ['-P', String(process.pid)], { stdio: 'ignore' });
  } catch {
    /* yut */
  }
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (schemaSyncTimer) clearInterval(schemaSyncTimer);
    closeWebSybaseManagers();
    killChildBridges();
    process.exit(0);
  });
}
process.on('exit', killChildBridges);
