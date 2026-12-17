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
 *   GET  /api/schema        -> tablolar + ilişkiler (?connection=X)
 *   GET  /api/table         -> tablo detayı (?connection=X&table=Y)
 *   POST /api/schema/refresh-> şema önbelleğini temizler
 *   POST /api/query         -> { connection, query } çalıştırır (debug)
 *   GET  /api/debug/last    -> son sorgunun ham JSON kaydı
 *   GET  /api/about         -> uygulama bilgisi (sürüm, GitHub)
 *
 * Güvenlik: varsayılan olarak yalnızca 127.0.0.1'e bağlanır.
 * Ortam değişkenleri: PORT (varsayılan 7788), HOST (varsayılan 127.0.0.1).
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, resolveConnection } from '../config.mjs';
import { getSchema, getTableDetail, clearSchemaCache } from './schema.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const PORT = Number(process.env.PORT) || 7788;
const HOST = process.env.HOST || '127.0.0.1';

const GITHUB_URL = 'https://github.com/engintalay/databaseMCP';

// Son sorgunun tam kaydı (ham sürücü çıktısı dahil) — oturum belleğinde.
let lastQuery = null;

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
  }));
}

/**
 * Sorguyu çalıştırır ve ham sürücü çıktısını da döndürür.
 * SELECT/WITH -> query (satırlar), diğerleri -> execute (yazma/DDL).
 */
async function runQuery({ connection, query }) {
  const { connections } = loadConfig();

  if (!connection) throw new Error('Bağlantı seçilmedi.');
  if (!connections[connection]) throw new Error(`Bağlantı bulunamadı: ${connection}`);
  if (!query || !String(query).trim()) throw new Error('Sorgu boş.');

  const conn = resolveConnection(connections[connection]);
  const isSelect = /^\s*(select|with)\b/i.test(String(query));
  const startedAt = Date.now();

  let result;
  if (conn.type === 'sybase') {
    const { SybaseManager } = await import('../mcp/db/sybase.mjs');
    const db = new SybaseManager([conn]);
    result = isSelect
      ? await db.query(conn.id, query, 0, { debug: true })
      : await db.execute(conn.id, query, { debug: true });
  } else if (conn.type === 'pg') {
    const { PgManager } = await import('../mcp/db/pg.mjs');
    const db = new PgManager(conn);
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

  const raw = result?.debug?.raw ?? null;
  const columns =
    result?.columns ||
    (Array.isArray(result?.debug?.fields) ? result.debug.fields.map((f) => f.name) : []) ||
    (Array.isArray(result?.rows) && result.rows[0] ? Object.keys(result.rows[0]) : []);

  return {
    timestamp: new Date().toISOString(),
    connection,
    connectionId: conn.id,
    type: conn.type,
    query,
    executedSql: result?.debug?.executedSql ?? query,
    durationMs: Date.now() - startedAt,
    success: true,
    rowCount: result?.rowCount ?? (Array.isArray(result?.rows) ? result.rows.length : 0),
    columns,
    rows: result?.rows ?? [],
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

    if (pathname === '/api/schema' && req.method === 'GET') {
      const connection = url.searchParams.get('connection');
      if (!connection) return sendJson(res, 400, { error: 'connection parametresi gerekli.' });
      try {
        return sendJson(res, 200, await getSchema(connection));
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/table' && req.method === 'GET') {
      const connection = url.searchParams.get('connection');
      const table = url.searchParams.get('table');
      if (!connection || !table) {
        return sendJson(res, 400, { error: 'connection ve table parametreleri gerekli.' });
      }
      try {
        return sendJson(res, 200, await getTableDetail(connection, table));
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/schema/refresh' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      clearSchemaCache(body?.connection || null);
      return sendJson(res, 200, { ok: true });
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
