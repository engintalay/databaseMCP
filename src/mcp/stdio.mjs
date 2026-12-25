#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, resolveConnection } from '../config.mjs';
import { recordDetectedRelations } from '../web/relations.mjs';
import { recordTrace } from '../trace.mjs';

const server = new Server(
  {
    name: 'databaseMCP',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
    instructions:
      'databaseMCP: yapılandırılmış veritabanlarında SQL çalıştırır. ' +
      'Kullanıcı "databaseMCP help" yazar veya yardım isterse `help` tool\'unu çağır. ' +
      'ÖNEMLİ: tool çıktısı kullanıcıya görünmez; bu yüzden dönen dokümanı ÖZETLEMEDEN, ' +
      'eksiksiz ve kelimesi kelimesine markdown olarak yanıtına yaz. ' +
      'Akış: list_connections -> select_connection -> execute_query. ' +
      'execute_query connection verilmezse aktif VT üzerinde çalışır. ' +
      'Ham JSON/debug için execute_query\'e debug:true verin veya debug_last_query tool\'unu çağırın.',
  }
);

// Aktif VT durumu (oturum bazında)
let activeConnectionId = null;

// Son sorgunun ham (debug) kaydı — oturum bazında bellekte tutulur.
let lastQueryDebug = null;

// Debug kaydının diske yazıldığı dosya (git'e düşmez: output/ gitignore'da).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEBUG_FILE = path.join(__dirname, '..', '..', 'output', 'last-query.json');

/**
 * Son sorgu debug kaydını diske yazar. MCP stdio kanalını bozmamak için
 * stdout'a ASLA yazılmaz; yalnızca dosyaya ve stderr'e yazılır.
 * @param {object} record
 */
function persistDebug(record) {
  try {
    fs.mkdirSync(path.dirname(DEBUG_FILE), { recursive: true });
    fs.writeFileSync(DEBUG_FILE, JSON.stringify(record, null, 2), 'utf8');
  } catch (err) {
    // Diske yazma başarısız olsa da sorgu sonucu etkilenmemeli.
    process.stderr.write(`[databaseMCP] debug dosyası yazılamadı: ${err.message}\n`);
  }
}

const tools = [
  {
    name: 'list_connections',
    description: 'Yapılandırılmış veritabanı bağlantılarını listeler.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'select_connection',
    description: 'Aktif veritabanı bağlantısını seçer. execute_query için varsayılan VT olur.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: { 
          type: 'string', 
          description: 'Connection ID (list_connections ile görülebilir)' 
        },
      },
      required: ['connection'],
    },
  },
  {
    name: 'execute_query',
    description: 'Veritabanında SQL sorgusu çalıştırır. Sadece SELECT sorguları için önerilir. connection parametresi verilmezse aktif VT kullanılır. debug: true verilirse ham sürücü çıktısı (raw JSON) yanıta eklenir ve output/last-query.json dosyasına yazılır.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: { 
          type: 'string', 
          description: 'Connection ID (opsiyonel, verilmezse aktif VT kullanılır)' 
        },
        query: { type: 'string', description: 'SQL query to execute' },
        debug: {
          type: 'boolean',
          description: 'true ise ham sürücü çıktısını (raw JSON) yanıta ekler ve output/last-query.json dosyasına yazar.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'debug_last_query',
    description: 'Son çalıştırılan sorgunun ham (debug) JSON kaydını döndürür. Kayıt yoksa hata döner. Parametre almaz.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'help',
    description: 'databaseMCP kullanım dokümanını döndürür: tool listesi, kullanım akışı, örnekler ve mevcut bağlantılar.',
    inputSchema: { type: 'object', properties: {} },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

// MCP tool sonucu: düz nesneyi content formatına çevirir
function ok(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

// Kullanım dokümanı (canlı bağlantı bilgileriyle)
function buildHelp() {
  const { connections } = loadConfig();
  const entries = Object.entries(connections);
  const activeEntry = entries.find(([, c]) => c.id === activeConnectionId);

  const connLines = entries.length
    ? entries
        .map(([name, c]) => {
          const mark = c.id === activeConnectionId ? '  <-- AKTİF' : '';
          const db = c.database || c.dbname || '-';
          return `  - ${name}  [${c.type}]  ${c.host}:${c.port}/${db}  (env: ${c.environment || '-'})${mark}`;
        })
        .join('\n')
    : '  (tanımlı bağlantı yok)';

  return `# databaseMCP — Kullanım Dokümanı

databaseMCP, yapılandırılmış veritabanlarına (Sybase, PostgreSQL) SQL sorgusu
çalıştırmak için bir MCP sunucusudur. Oturum bazında "aktif VT" (veritabanı)
kavramı vardır: bir kez seçersiniz, sonraki sorgular o VT üzerinde çalışır.

## Tool'lar

1. list_connections
   Yapılandırılmış tüm bağlantıları listeler. Aktif olan "isActive: true" ile
   işaretlenir. Parametre almaz.

2. select_connection
   Aktif VT'yi seçer. Bundan sonra connection parametresi verilmeyen
   execute_query çağrıları bu VT üzerinde çalışır.
   Parametre: { "connection": "<bağlantı adı>" }

3. execute_query
   SQL sorgusu çalıştırır. Sadece SELECT önerilir (yazma/DDL risklidir).
   Parametre: { "query": "<SQL>", "connection": "<opsiyonel>", "debug": <opsiyonel bool> }
   - connection verilmezse aktif VT kullanılır.
   - Aktif VT yoksa ve connection verilmezse hata döner.
   - debug: true verilirse ham sürücü çıktısı (raw JSON) yanıta eklenir.

4. debug_last_query
   Son çalıştırılan sorgunun ham (debug) JSON kaydını döndürür.
   Parametre almaz. Kayıt her sorguda otomatik tutulur; ayrıca
   output/last-query.json dosyasına yazılır.

5. help
   Bu dokümanı döndürür.

## Önerilen akış

  1) list_connections            -> mevcut bağlantıları gör
  2) select_connection           -> birini aktif yap
  3) execute_query               -> sorguyu çalıştır (connection gerekmez)

## Örnekler

  # Bağlantıları listele
  list_connections

  # evdb_test'i aktif yap
  select_connection { "connection": "evdb_test" }

  # Aktif VT üzerinde sorgu
  execute_query { "query": "SELECT TOP 10 * FROM dbo.SOME_TABLE" }

  # Belirli bir bağlantı üzerinde (aktif VT'yi değiştirmeden)
  execute_query { "connection": "RAPOR", "query": "SELECT 1 AS test" }

  # Ham JSON ile debug
  execute_query { "query": "SELECT TOP 10 * FROM dbo.SOME_TABLE", "debug": true }

  # Son sorgunun ham kaydını gör
  debug_last_query

## Mevcut bağlantılar
${connLines}

## Aktif VT
  ${activeEntry ? `${activeEntry[0]} (${activeConnectionId})` : 'seçilmedi — önce select_connection kullanın'}

## Notlar
- Aktif VT seçimi oturum (sunucu süreci) bazındadır; sunucu yeniden
  başlarsa sıfırlanır.
- Sorgu sonuçları JSON olarak döner.
- Debug: her sorgunun ham kaydı bellekte tutulur ve output/last-query.json
  dosyasına yazılır. debug_last_query ile son kaydı, debug: true ile de
  sorgu yanıtının içinde ham sürücü çıktısını alırsınız.
- Yazma/DDL sorguları çalıştırmadan önce etkiyi (WHERE, satır sayısı)
  doğrulayın.
- Bağlantı tanımları config.json içinde, şifreler dbpassword.json içinde
  (şifreli) tutulur.
`;
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name } = request.params;

  if (name === 'help') {
    return { content: [{ type: 'text', text: buildHelp() }] };
  }

  if (name === 'list_connections') {
    const { connections } = loadConfig();
    const list = Object.entries(connections).map(([connName, conn]) => ({
      name: connName,
      id: conn.id,
      type: conn.type,
      environment: conn.environment,
      host: conn.host,
      port: conn.port,
      database: conn.database || conn.dbname,
      isActive: conn.id === activeConnectionId,
    }));
    return ok({ connections: list });
  }

  if (name === 'select_connection') {
    const { connection: connName } = request.params.arguments;
    const { connections } = loadConfig();

    if (!connections[connName]) {
      throw new Error(`Connection not found: ${connName}`);
    }

    activeConnectionId = connections[connName].id;
    return ok({
      success: true,
      message: `Aktif VT seçildi: ${connName} (${activeConnectionId})`,
      activeConnectionId,
    });
  }

  if (name === 'execute_query') {
    const { connection: connName, query, debug } = request.params.arguments;
    const { connections } = loadConfig();

    // VT belirtilmediyse aktif VT kullan
    let selectedConnName = connName;
    if (!selectedConnName) {
      if (!activeConnectionId) {
        throw new Error('VT seçilmedi. Önce select_connection ile VT seçin veya execute_query\'e connection parametresi verin.');
      }
      // Aktif VT'nin ismini bul
      const entry = Object.entries(connections).find(([_, conn]) => conn.id === activeConnectionId);
      if (!entry) {
        throw new Error(`Aktif VT bulunamadı: ${activeConnectionId}`);
      }
      selectedConnName = entry[0];
    }

    if (!connections[selectedConnName]) {
      throw new Error(`Connection not found: ${selectedConnName}`);
    }

    const conn = resolveConnection(connections[selectedConnName]);
    const startedAt = Date.now();

    try {
      let result;

      if (conn.type === 'sybase') {
        const { SybaseManager } = await import('./db/sybase.mjs');
        const db = new SybaseManager([conn]);
        try {
          result = await db.execute(conn.id, query, { debug: Boolean(debug) });
        } finally {
          // İstek başına kurulan yönetici: Java köprüsünü kapat.
          db.close();
        }
      } else if (conn.type === 'pg') {
        const { PgManager } = await import('./db/pg.mjs');
        const db = new PgManager(conn);
        await db.connect();
        try {
          result = await db.execute(query, { debug: Boolean(debug) });
        } finally {
          await db.disconnect();
        }
      } else {
        throw new Error(`Unsupported database type: ${conn.type}`);
      }

      // Debug kaydı: her sorguda tutulur (debug_last_query ile erişilebilir).
      lastQueryDebug = {
        timestamp: new Date().toISOString(),
        connection: selectedConnName,
        connectionId: conn.id,
        type: conn.type,
        query,
        durationMs: Date.now() - startedAt,
        success: true,
        result,
      };
      persistDebug(lastQueryDebug);

      // Audit logu: VT, sorgu, süre, başarı, satır sayısı dosyaya yazılır.
      recordTrace({
        kind: 'mcp',
        op: 'execute_query',
        connection: selectedConnName,
        database: conn.dbname || conn.database || null,
        type: conn.type,
        durationMs: Date.now() - startedAt,
        success: true,
        rowCount: result?.rowCount ?? (Array.isArray(result?.rows) ? result.rows.length : null),
        sql: query,
      });

      // JOIN ... ON eşleşmelerini schema.yaml'a "tespit edildi" olarak yaz.
      try {
        recordDetectedRelations({
          connection: selectedConnName,
          sql: query,
          database: conn.dbname || conn.database || null,
        });
      } catch {
        /* tespit yazımı sorgu sonucunu etkilemez */
      }

      return ok({ result });
    } catch (err) {
      lastQueryDebug = {
        timestamp: new Date().toISOString(),
        connection: selectedConnName,
        connectionId: conn.id,
        type: conn.type,
        query,
        durationMs: Date.now() - startedAt,
        success: false,
        error: { name: err?.name, message: err?.message, stack: err?.stack },
      };
      persistDebug(lastQueryDebug);
      recordTrace({
        kind: 'mcp',
        op: 'execute_query',
        connection: selectedConnName,
        database: conn.dbname || conn.database || null,
        type: conn.type,
        durationMs: Date.now() - startedAt,
        success: false,
        error: err?.message || String(err),
        sql: query,
      });
      throw err;
    }
  }

  if (name === 'debug_last_query') {
    if (!lastQueryDebug) {
      throw new Error('Henüz çalıştırılmış bir sorgu yok. Önce execute_query kullanın.');
    }
    return ok({ debugFile: DEBUG_FILE, lastQuery: lastQueryDebug });
  }

  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);

/**
 * Kapanışta Sybase Java köprüsü çocuk süreçlerini sonlandır (yetim süreç
 * birikmesini ve JZ0C0 "Connection is already closed" hatalarını önler).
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
    killChildBridges();
    process.exit(0);
  });
}
process.on('exit', killChildBridges);
