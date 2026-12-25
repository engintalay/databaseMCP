'use strict';

/**
 * Sybase ASE sarmalısı (node-sybase: Java/JDBC köprüsü + jconn3).
 *
 * Mimari: her sorgu bir `java -jar JavaSybaseLink.jar ...` subprocess'ı açar,
 * JSON satırlarıyla konuşur. Bu sürücünün iki sınırlaması vardır ve burada
 * yönetilir:
 *   1. Sürücü her sorguda process.stdout'a console.log yazar. Bu, MCP'nin
 *      stdio JSON-RPC kanalını bozar. Bu yüzden her sorgu console çıktısını
 *      geçici olarak sustururuz.
 *   2. Yazma (INSERT/UPDATE/DELETE) işlemleri etkilenen satır sayısını
 *      döndürmez (boş dizi). Bu yüzden "yürütüldü" olarak raporlanır.
 *
 * Alan adları: host, port, dbname, username, password.
 */

const path = require('node:path');
const fs = require('node:fs');
const SyBase = require('node-sybase');
const { withNoProxy } = require('../proxy');
const { applyJavaEnv } = require('./java');

// java.config.json / JAVA_HOME / PATH sırasıyla Java'yı seç ve PATH'e uygula.
applyJavaEnv();

// Köprü jar'ının mutlak yolu (manifest Class-Path 'lib/...' jar'ın kendi
// konumuna göre çözülür, bu yüzden CWD'den bağımsızdır).
const JAR_PATH = path.join(
  __dirname,
  '..',
  '..',
  'node_modules',
  'node-sybase',
  'dist',
  'sybase',
  'JavaSybaseLink',
  'dist',
  'JavaSybaseLink.jar',
);

const SYBASE_PORT = 5000;

/**
 * console çıktısını geçici olarak susturur (MCP stdio kanalını korumak için).
 */
function quietConsole(fn) {
  const orig = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
  };
  const silent = () => {};
  console.log = console.error = console.warn = console.info = console.debug = silent;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      Object.assign(console, orig);
    });
}

/**
 * Sybase sarmalısı. Başlatmada bağlantı açmaz (min:0); ilk sorguda açar.
 * @param {Array<object>} connections - [{name, host, port, dbname, username, password, environment, poolMax}]
 */
class SybaseManager {
  constructor(connections) {
    if (!Array.isArray(connections) || connections.length === 0) {
      throw new Error('SybaseManager: en az bir bağlantı gerekli.');
    }

    const DBInfos = connections.map((c) => ({
      name: c.name,
      host: c.host,
      port: Number(c.port) || SYBASE_PORT,
      dbname: c.dbname,
      username: c.username,
      password: c.password,
      jarPath: JAR_PATH,
      max: c.poolMax || 5,
      min: 0, // başlatmada bağlantı açma (yavaş/hataya açık başlatmayı önler)
    }));

    if (!fs.existsSync(JAR_PATH)) {
      throw new Error(`Sybase köprü jar'ı bulunamadı: ${JAR_PATH}`);
    }

    this.jarPath = JAR_PATH;
    this.sybase = new SyBase(DBInfos);
  }

  /** Bağlantı adlarını döndürür. */
  listConnections() {
    return Object.keys(this.sybase.DBPools || {});
  }

  /** Adın geçerli bir bağlantı olup olmadığını döndürür. */
  has(name) {
    return Boolean(name) && Boolean(this.sybase.DBPools[name]);
  }

  /**
   * Raw exec (node-sybase). Promise -> (err, data).
   * @param {string} name
   * @param {string} sql
   */
  execRaw(name, sql) {
    return quietConsole(() => {
      if (!this.has(name)) {
        return Promise.reject(new Error(`Sybase bağlantısı bulunamadı: "${name}"`));
      }
      // node-sybase'ın SyBase.exec() metodu named pool için yanlışlıkla
      // generic-pool nesnesi üzerinden .execute() çağırıyor ("pool.execute is
      // not a function"). Bu yüzden doğrudan DBPool sarmalısının execute()
      // metodunu kullanırız; o bir Promise döndürür ve sonucu resolver.
      const pool = this.sybase.DBPools[name];
      if (!pool || typeof pool.execute !== 'function') {
        return Promise.reject(new Error(`Sybase bağlantısı bulunamadı: "${name}"`));
      }
      // GO batch ayırıcısı istemci komutudur; JDBC'ye ardışık cümleler olarak gider.
      return pool.execute(convertGoBatches(sql));
    });
  }

  /**
   * Kullanıcı tablolarını (sysobjects) döndürür.
   * @param {string} name
   */
  async listTables(name) {
    return withNoProxy(async () => {
      const data = await this.execRaw(name, `SELECT name FROM sysobjects WHERE type = 'U' ORDER BY name`);
      return normalizeResult(data);
    });
  }

  /**
   * Okuma sorgusunu normalize edilmiş {rows, columns} olarak döndürür.
   * @param {string} name
   * @param {string} sql
   * @param {number} [limit]
   */
  async query(name, sql, limit) {
    return withNoProxy(async () => {
      let rawSql = applySybaseLimit(sql, limit);
      const data = await this.execRaw(name, rawSql);
      // Birden çok result set: hepsi alınır (rows birleştirilir, resultSets ayrı).
      return normalizeResult(data, { all: true });
    });
  }

  /**
   * Yazma / DDL. Etkilenen satır sayısı sürücü tarafından döndürülmez.
   * @param {string} name
   * @param {string} sql
   */
  async execute(name, sql) {
    return withNoProxy(async () => {
      const rawSql = sql.trim().replace(/;+\s*$/, '');
      const data = await this.execRaw(name, rawSql);
      // GO ile ayrılmış birden çok sorgu/result set desteklenir.
      const normalized = normalizeResult(data, { all: true });
      return {
        success: true,
        // Yazma/DDL'de etkilenen satır sayısı sürücüce dönmez (0 kalır);
        // SELECT içeren batch'lerde dönen toplam satır sayısıdır.
        rowCount: normalized.rows.length,
        affectedUnknown: true,
        rows: normalized.rows,
        columns: normalized.columns,
        resultSets: normalized.resultSets,
      };
    });
  }

  /**
   * Toplu ekleme. node-sybase pool her çağrıda bağlantıyı bıraktığı için tüm
   * INSERT'ler tek bir exec içinde (; ile) gönderilir ve BEGIN/COMMIT ile
   * atomik yapılır.
   * @param {string} name
   * @param {string} table
   * @param {Array<string>} headers
   * @param {Array<object>} rows
   */
  async bulkInsert(name, table, headers, rows) {
    return withNoProxy(async () => {
      const sql = buildBulkInsert(table, headers, rows);
      const data = await this.execRaw(name, sql);
      const normalized = normalizeResult(data);
      return {
        success: true,
        rowCount: normalized.rows.length,
        affectedUnknown: true,
      };
    });
  }

  /**
   * Tablo tanımı (sp_columns). İlk result set döndürülür.
   * @param {string} name
   * @param {string} tableName
   */
  async describeTable(name, tableName) {
    return withNoProxy(async () => {
      const data = await this.execRaw(name, `sp_columns '${tableName.replace(/'/g, "''")}'`);
      // sp_columns birden fazla result set döndürür; ilkini kullan.
      return normalizeResult(data);
    });
  }
}

/**
 * Sürücü çıktısını ({rows, columns}) normalizer.
 * null değerler sürücü tarafından atlandığı için sütunlar tüm satırdan birleştirilir.
 * @param {*} data
 * @returns {{rows: Array<object>, columns: Array<string>}}
 */
/**
 * Sybase ASE için LIMIT/TOP'u uygun forma getirir.
 *
 * Sybase ASE (jconn3) SQL sözdizimi `LIMIT n`'i desteklemez; satır sınırı
 * için `TOP n` kullanılmalıdır. Ayrıca sorgu sonundaki ';' karakterini de
 * temizleriz (ASE onu reddeder).
 *
 * - Sorgu `SELECT` ile başlıyorsa, `SELECT`'den sonra `TOP n` ekleriz ve
 *   sütun takma adlarını koruruz.
 * - Sorgu zaten `TOP`/`LIMIT` içeriyorsa dokunmayız.
 * - Diğer durumlarda sorguyu alt sorgu olarak sararız.
 *
 * @param {string} sql
 * @param {number} [limit]
 * @returns {string}
 */
function applySybaseLimit(sql, limit) {
  let rawSql = String(sql == null ? '' : sql).trim();
  // Sondaki ';' karakterlerini temizle (ASE reddeder).
  rawSql = rawSql.replace(/;+\s*$/, '');

  if (!limit || limit <= 0) return rawSql;
  // Zaten top/limit varsa dokunma.
  if (/\b(top|limit)\b/i.test(rawSql)) return rawSql;

  const top = `TOP ${Number(limit)}`;
  const m = /^select\s+/i.exec(rawSql);
  if (m) {
    return rawSql.replace(/^select\s+/i, `SELECT ${top} `);
  }
  // Alt sorgu olarak sar.
  return `SELECT ${top} * FROM (${rawSql}) AS _limit`;
}

/**
 * GO batch ayırıcısını JDBC batch'ine çevirir.
 *
 * `GO` sunucu komutu değildir (isql/sqlcmd istemci ayırıcıdır); JDBC'ye
 * aynen giderse sözdizimi hatası verir. Satırdaki tek başına `GO`
 * (büyük/küçük harf duyarsız, sonda `-- yorum` olabilir) batch sınırıdır;
 * `GO 3` batch'i 3 kez tekrarlar (en çok 100). Batch'ler ayrı cümleler
 * olarak aynı yürütmeye gönderilir (ASE'de `;` ayırıcı değildir, sözdizimi
 * hatası verir); böylece aynı oturumda birden çok sorgu çalışır ve köprü
 * birden çok result set döndürür. GO olmayan SQL aynen döner.
 * @param {*} sql
 * @returns {string}
 */
function convertGoBatches(sql) {
  const text = String(sql == null ? '' : sql);
  if (!/\bGO\b/i.test(text)) return text;

  const batches = [];
  let current = [];
  let found = false;
  const flush = (repeatRaw) => {
    const batch = current.join('\n').trim().replace(/;+\s*$/, '');
    current = [];
    if (!batch) return;
    let n = parseInt(repeatRaw || '1', 10);
    if (!Number.isFinite(n) || n < 1) n = 1;
    if (n > 100) n = 100;
    for (let i = 0; i < n; i++) batches.push(batch);
  };

  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*GO(?:\s+(\d+))?\s*(?:--.*)?$/i.exec(line);
    if (m) {
      found = true;
      flush(m[1]);
    } else {
      current.push(line);
    }
  }
  flush('1');

  if (!found) return text;
  return batches.join('\n');
}

/** Köprü çıktısını result set listesine çevirir: [{rows, columns}, ...]. */
function normalizeResultSets(data) {
  const toSet = (rowsArr) => {
    const rows = [];
    const columnSet = new Set();
    if (Array.isArray(rowsArr)) {
      for (const row of rowsArr) {
        if (row && typeof row === 'object') {
          rows.push(row);
          for (const k of Object.keys(row)) columnSet.add(k);
        }
      }
    }
    return { rows, columns: Array.from(columnSet) };
  };

  if (Array.isArray(data)) {
    if (data.length === 0) return [];
    if (Array.isArray(data[0])) return data.filter(Array.isArray).map(toSet);
    return [toSet(data)];
  }
  if (data && typeof data === 'object') return [toSet([data])];
  return [];
}

function normalizeResult(data, opts = {}) {
  const sets = normalizeResultSets(data);
  if (opts && opts.all) {
    // Tüm result setler: rows birleştirilir, resultSets ayrıca döner.
    const rows = [];
    const columnSet = new Set();
    for (const s of sets) {
      rows.push(...s.rows);
      for (const c of s.columns) columnSet.add(c);
    }
    return { rows, columns: Array.from(columnSet), resultSets: sets };
  }
  // Varsayılan: yalnızca ilk result set (listTables/describeTable uyumu).
  const first = sets[0] || { rows: [], columns: [] };
  return { rows: first.rows, columns: first.columns };
}

/**
 * Toplu INSERT cümlelerini (; ile ayrılmış tek bir SQL dizisi oluşturur.
 * @param {string} table
 * @param {Array<string>} headers
 * @param {Array<object>} rows
 * @returns {string}
 */
function buildBulkInsert(table, headers, rows) {
  const colList = headers.map((c) => `[${c}]`).join(', ');
  const statements = rows.map((row) => {
    const vals = headers.map((h) => quoteSybase(row[h])).join(', ');
    return `INSERT INTO [${table}] (${colList}) VALUES (${vals})`;
  });
  return `BEGIN TRANSACTION; ${statements.join('; ')}; COMMIT;`;
}

/**
 * Sybase ASE için değeri SQL literal'a çevirir.
 * @param {*} v
 * @returns {string}
 */
function quoteSybase(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/'/g, "''")}'`;
}

module.exports = { SybaseManager, normalizeResult, normalizeResultSets, convertGoBatches, buildBulkInsert, quoteSybase, JAR_PATH };
