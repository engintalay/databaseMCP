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

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import SyBase from 'node-sybase';
import { withNoProxy } from './proxy.mjs';
import { applyJavaEnv } from '../../db/java.js';

// java.config.json / JAVA_HOME / PATH sırasıyla Java'yı seç ve PATH'e uygula.
applyJavaEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Köprü jar'ının mutlak yolu (manifest Class-Path 'lib/...' jar'ın kendi
// konumuna göre çözülür, bu yüzden CWD'den bağımsızdır).
const JAR_PATH = (() => {
  // Yamalı köprü (SHOWPLAN mesajlarını result set olarak taşır) repoda vendor'lanır;
  // yoksa node-sybase'ın jar'ına düşülür.
  const vendor = path.join(
    __dirname, '..', '..', '..',
    'vendor', 'JavaSybaseLink', 'JavaSybaseLink.jar',
  );
  if (fs.existsSync(vendor)) return vendor;
  return path.join(
    __dirname,
    '..',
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
})();

const SYBASE_PORT = 5000;

/**
 * Sybase JDBC köprüsü (JavaSybaseLink), bağlantı özelliklerini çalışma
 * dizinindeki `sybaseConfig.properties` dosyasından okur (MyProperties) ve
 * JDBC sürücüsüne geçirir. Karakter kümesini (CHARSET) buraya yazarak
 * Türkçe (cp1254) verinin doğru çözülmesini sağlarız. Dosya yoksa sürücü
 * varsayılanı (Latin-1) kullanılır ve ğ/ş/İ gibi karakterler '?' olur.
 *
 * Not: köprü jar'ı dosyayı CWD'den okur; aynı süreçteki tüm Sybase
 * bağlantıları bu dosyayı paylaşır. Uygulamada tüm Sybase bağlantıları
 * cp1254 olduğundan bu kabul edilebilir.
 * @param {string} charset
 */
function writeSybaseConfig(charset) {
  const file = path.join(process.cwd(), 'sybaseConfig.properties');
  const content = `CHARSET=${charset}\n`;
  try {
    let current = '';
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch {
      /* dosya yok */
    }
    if (current === content) return;
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    /* yazılamazsa sürücü varsayılanı kullanılır */
  }
}

/**
 * Sorgu zaman aşımı (ms). Erişilemeyen bir sunucuda Java köprüsü sonsuza kadar
 * asılı kaldığı için varsayılan olarak 30 sn'de kesilir.
 * DATABASEMCP_QUERY_TIMEOUT_MS ile değiştirilebilir.
 */
const QUERY_TIMEOUT_MS = Number(process.env.DATABASEMCP_QUERY_TIMEOUT_MS) || 30000;

/**
 * Promise'e zaman aşımı ekler. Zaman aşımında `onTimeout` çağrılır (asılı
 * process'i temizlemek için) ve hata ile reject edilir.
 * @param {Promise} promise
 * @param {number} ms
 * @param {Function} [onTimeout]
 * @returns {Promise}
 */
function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout && onTimeout();
      } catch {
        /* temizlik hatası yutulur */
      }
      reject(new Error(`Sorgu zaman aşımına uğradı (${ms} ms). Sunucu erişilemiyor olabilir.`));
    }, ms);
  });
  // Zaman aşımından sonra gelen geç sonucu yut (unhandled rejection olmasın).
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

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
 * Ölü JDBC bağlantısını gösteren hata metinleri. Java köprüsü öldüğünde veya
 * ağ koptuğunda sürücü bu hataları döndürür; havuzdaki istemci artık
 * kullanılamaz.
 */
const DEAD_CONN_RE = /JZ0C0|JZ006|JZ00[0-9]|Connection is already closed|isn't connected|EPIPE|write after end|ECONNRESET|socket hang up/i;

/** Hatanın ölü bağlantı kaynaklı olup olmadığını söyler. */
function isDeadConnectionError(err) {
  const msg = `${err?.message || err || ''}`;
  return DEAD_CONN_RE.test(msg);
}

/** İstemcinin Java köprüsü hâlâ ayakta mı? */
function isClientAlive(client) {
  const proc = client?.javaDB;
  if (!proc) return false;
  if (proc.killed || proc.exitCode !== null) return false;
  return client.connected !== false;
}

/**
 * Havuzdan bir istemciyi yok eder.
 *
 * node-sybase'ın `_destroy` fonksiyonu yalnızca `isConnected()` true iken
 * resolve eder; ölü istemcide Promise sonsuza kadar asılı kalır ve
 * generic-pool kapasitesi sızar (havuz tükenir, acquire kilitlenir). Bu
 * yüzden yok etmeden önce bayrağı düzeltiriz; `disconnect()` zaten ölü
 * süreçte no-op'tur.
 * @param {object} pool - DBPool sarmalı
 * @param {object} client
 */
function destroyClient(pool, client) {
  if (!client) return;
  try {
    client.connected = true;
    pool.pool.destroy(client).catch(() => {});
  } catch {
    /* yut */
  }
}

/**
 * Sybase sarmalısı. Başlatmada bağlantı açmaz (min:-1); ilk sorguda açar.
 * @param {Array<object>} connections - [{name, host, port, dbname, username, password, environment, poolMax}]
 */
class SybaseManager {
  constructor(connections) {
    if (!Array.isArray(connections) || connections.length === 0) {
      throw new Error('SybaseManager: en az bir bağlantı gerekli.');
    }

    const DBInfos = connections.map((c) => ({
      name: c.name || c.id || 'default',
      host: c.host,
      port: Number(c.port) || SYBASE_PORT,
      dbname: c.dbname,
      username: c.username,
      password: c.password,
      charset: c.charset || 'cp1254',
      jarPath: JAR_PATH,
      max: c.poolMax || 5,
      // node-sybase `min: opts.min || 2` yazdığı için 0 geçersizdir (2'ye
      // döner) ve her havuz açılışta 2 Java köprüsü başlatır. Negatif değer
      // ön ısıtmayı tamamen kapatır; istemciler talep üzerine açılır.
      min: -1,
    }));

    if (!fs.existsSync(JAR_PATH)) {
      throw new Error(`Sybase köprü jar'ı bulunamadı: ${JAR_PATH}`);
    }

    // JDBC köprüsüne karakter kümesini ilet (Türkçe cp1254).
    writeSybaseConfig(DBInfos[0].charset);

    this.jarPath = JAR_PATH;
    this.sybase = new SyBase(DBInfos);
    this.timeoutMs = QUERY_TIMEOUT_MS;
    // Bağlantı başına canlı istemciler (resetPool'da Java süreçlerini
    // öldürebilmek için).
    this.clients = new Map();
  }

  /**
   * Havuzdaki istemcileri ve Java köprü süreçlerini kapatır. Havuz nesnesi
   * korunur; sonraki acquire yeni istemci açar.
   * @param {string} name
   */
  resetPool(name) {
    const old = this.sybase.DBPools?.[name];
    // Havuzdaki tüm istemcilerin Java köprülerini öldür; aksi hâlde yetim
    // süreçler birikir ve Sybase bağlantı limitini tüketir.
    const tracked = this.clients.get(name);
    if (tracked) {
      for (const client of tracked) {
        const pid = client?.javaDB?.pid;
        if (pid) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* süreç zaten ölmüş olabilir */
          }
        }
        client.connected = true; // _destroy'un asılı kalmasını önle
      }
      tracked.clear();
    }
    if (old?.pool) {
      try {
        old.pool.clear().catch(() => {});
      } catch {
        /* yut */
      }
    }
  }

  /**
   * Zaman aşımına uğrayan istemcinin Java köprüsünü PID ile öldürür ve
   * havuzu sıfırlar. Böylece sonraki sorgular ölü istemciye takılmaz.
   * @param {string} name
   * @param {object} [client]
   */
  killHung(name, client) {
    const pid = client?.javaDB?.pid;
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* süreç zaten ölmüş olabilir */
      }
    }
    this.resetPool(name);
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
   * Havuzdan bir istemci alıp sorguyu çalıştırır. İstemci ölüyse havuza
   * geri bırakılmaz, yok edilir.
   * @param {string} name
   * @param {string} sql
   * @param {{client?:object}} holder - zaman aşımında PID'ye erişmek için
   */
  async executeOnce(name, sql, holder) {
    const pool = this.sybase.DBPools[name];
    if (!pool || typeof pool.pool?.acquire !== 'function') {
      throw new Error(`Sybase bağlantısı bulunamadı: "${name}"`);
    }
    // Havuzda ölmüş istemci kalmış olabilir (köprü süreci dışarıdan
    // öldürüldüğünde). Ölü istemciyle sorguya girmek callback hiç
    // çağrılmadığı için 30 sn timeout'a kadar asılı kalır; bu yüzden
    // istemciyi almadan önce canlılığını kontrol edip ölüyü atarız.
    let client = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = await pool.pool.acquire();
      if (isClientAlive(candidate)) {
        client = candidate;
        break;
      }
      destroyClient(pool, candidate);
    }
    if (!client) {
      throw new Error('Sybase: kullanılabilir canlı bağlantı yok (köprü süreci kapalı).');
    }
    holder.client = client;
    let tracked = this.clients.get(name);
    if (!tracked) {
      tracked = new Set();
      this.clients.set(name, tracked);
    }
    tracked.add(client);
    let dead = false;
    try {
      return await new Promise((resolve, reject) => {
        try {
          client.query(sql, (err, data) => (err ? reject(err) : resolve(data)));
        } catch (err) {
          reject(err);
        }
      });
    } catch (err) {
      dead = isDeadConnectionError(err) || !isClientAlive(client);
      throw err;
    } finally {
      tracked.delete(client);
      if (dead || !isClientAlive(client)) {
        destroyClient(pool, client);
      } else {
        try {
          pool.pool.release(client);
        } catch {
          /* yut */
        }
      }
    }
  }

  /**
   * Raw exec (node-sybase). Promise -> (err, data).
   * Ölü bağlantı hatasında havuz sıfırlanır ve sorgu bir kez yeniden denenir.
   * @param {string} name
   * @param {string} sql
   */
  execRaw(name, sql) {
    return quietConsole(async () => {
      if (!this.has(name)) {
        throw new Error(`Sybase bağlantısı bulunamadı: "${name}"`);
      }
      // GO batch ayırıcısı sunucu sözdizimi değil (istemci ayırıcıdır);
      // JDBC'ye gönderilmeden ardışık cümlelere çevrilir.
      const convertedSql = convertGoBatches(sql);
      const run = () => {
        const holder = {};
        return withTimeout(
          this.executeOnce(name, convertedSql, holder),
          this.timeoutMs,
          () => this.killHung(name, holder.client),
        );
      };
      try {
        return await run();
      } catch (err) {
        if (!isDeadConnectionError(err)) throw err;
        // Havuzdaki istemci ölmüş: havuzu yenile ve bir kez daha dene.
        this.resetPool(name);
        return await run();
      }
    });
  }

  /**
   * Aynı istemci üzerinde SET SHOWPLAN ON/OFF ile sorgu planını alır.
   * Plan metni, yamalı köprüde uyarıların result set olarak taşınmasıyla
   * [{message}] satırları şeklinde döner. Sorgu çalıştırılmaz (optimize edilir).
   * @param {string} name
   * @param {string} sql
   * @returns {Promise<{plan:string, raw:*}>}
   */
  showPlan(name, sql) {
    return quietConsole(async () => {
      if (!this.has(name)) {
        throw new Error(`Sybase bağlantısı bulunamadı: "${name}"`);
      }
      const holder = {};
      const run = async () => {
        const pool = this.sybase.DBPools[name];
        let client = null;
        for (let attempt = 0; attempt < 3 && !client; attempt += 1) {
          const candidate = await pool.pool.acquire();
          if (isClientAlive(candidate)) client = candidate;
          else destroyClient(pool, candidate);
        }
        if (!client) throw new Error('Sybase: kullanılabilir canlı bağlantı yok (köprü süreci kapalı).');
        holder.client = client;
        const q = (s) => new Promise((resolve, reject) => {
          try {
            client.query(s, (err, data) => (err ? reject(err) : resolve(data)));
          } catch (err) {
            reject(err);
          }
        });
        const clean = String(sql).trim().replace(/;+\s*$/, '');
        let planData;
        try {
          await q('SET SHOWPLAN ON').catch(() => {});
          planData = await q(clean);
        } finally {
          await q('SET SHOWPLAN OFF').catch(() => {});
          try { pool.pool.release(client); } catch { /* yut */ }
        }
        return planData;
      };
      // JOIN planları büyük tablolarda optimizer'da uzun sürebilir (örn. ~50 sn).
      const planTimeout = Math.max(
        this.timeoutMs,
        Number(process.env.DATABASEMCP_PLAN_TIMEOUT_MS) || 120000,
      );
      const data = await withTimeout(run(), planTimeout, () => this.killHung(name, holder.client));
      // Plan satırları: birden çok RS gelebilir; message kolonlu olan(lar)ı al,
      // varsa yalnızca SELECT planını içeren son bloğu döndür.
      const sets = Array.isArray(data) && Array.isArray(data[0]) ? data : [data];
      const texts = [];
      for (const rs of sets) {
        if (!Array.isArray(rs)) continue;
        for (const row of rs) {
          const m = row?.message ?? row?.Message;
          if (typeof m === 'string') texts.push(m);
        }
      }
      const full = texts.join('');
      const blocks = full.split(/QUERY PLAN FOR STATEMENT \d+ \(at line \d+\)\.\n/);
      const selectBlock = [...blocks].reverse().find((b) => /The type of query is SELECT/i.test(b));
      return { plan: selectBlock ? selectBlock.trim() : full, raw: data };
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
   * @param {{debug?: boolean}} [opts] - debug: true ise ham sürücü çıktısı da eklenir.
   */
  async query(name, sql, limit, opts = {}) {
    return withNoProxy(async () => {
      let rawSql = applySybaseLimit(sql, limit);
      const data = await this.execRaw(name, rawSql);
      // Birden çok result set: hepsi alınır (rows birleştirilir, resultSets ayrı).
      const normalized = normalizeResult(data, { all: true });
      if (opts.debug) {
        return { ...normalized, debug: { executedSql: convertGoBatches(rawSql), raw: data } };
      }
      return normalized;
    });
  }

  /**
   * Yazma / DDL. Etkilenen satır sayısı sürücü tarafından döndürülmez.
   * @param {string} name
   * @param {string} sql
   * @param {{debug?: boolean}} [opts] - debug: true ise ham sürücü çıktısı da eklenir.
   */
  async execute(name, sql, opts = {}) {
    return withNoProxy(async () => {
      const rawSql = sql.trim().replace(/;+\s*$/, '');
      const data = await this.execRaw(name, rawSql);
      // GO ile ayrılmış birden çok sorgu/result set desteklenir.
      const normalized = normalizeResult(data, { all: true });
      const out = {
        success: true,
        // Yazma/DDL'de etkilenen satır sayısı sürücüce dönmez (0 kalır);
        // SELECT içeren batch'lerde dönen toplam satır sayısıdır.
        rowCount: normalized.rows.length,
        affectedUnknown: true,
        rows: normalized.rows,
        columns: normalized.columns,
        resultSets: normalized.resultSets,
      };
      if (opts.debug) {
        out.debug = { executedSql: convertGoBatches(rawSql), raw: data, normalized };
      }
      return out;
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

  /**
   * Tüm havuzları ve Java köprüsü süreçlerini kapatır. Kısa ömürlü
   * (istek başına kurulan) yöneticilerde çağrılmazsa yetim `java` süreçleri
   * birikir ve Sybase bağlantı limitini tüketir.
   */
  close() {
    for (const name of this.listConnections()) {
      this.resetPool(name);
    }
    this.clients.clear();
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

export { SybaseManager, normalizeResult, normalizeResultSets, convertGoBatches, buildBulkInsert, quoteSybase, JAR_PATH };
