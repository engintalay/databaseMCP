/**
 * Konfigürasyon yönetimi.
 *
 * TEK DOĞRULUK KAYNAĞI: GLOBAL (kullanıcı seviyesi) config.
 *   Varsayılan: $XDG_CONFIG_HOME/databaseMCP/config.json
 *   (XDG_CONFIG_HOME yoksa ~/.config/databaseMCP/config.json).
 *   Git'e düşmez; birden fazla araç/proje tarafından paylaşılır.
 *
 * Proje (yerel) config artık VARSAYILAN OLARAK OKUNMAZ. Yalnızca
 * DATABASEMCP_CONFIG ortam değişkeni açıkça verilirse okunur (opt-in) ve
 * aynı adlı global bağlantıların üzerine yazar. Bu, proje kökünde kalmış
 * eski/ölü bağlantı tanımlarının (ör. erişilemeyen host) global'i ezmesini
 * engeller.
 *
 * Şifre koruması (şifreler ayrı dosyada): kullanıcı şifreleri config.json
 * içinde DÜZ METIN ya da "enc:..." olarak YAZILABİLİR; ancak sunucu başladığında
 * loader bunları config.json'dan OUTARIP aynı dizindeki `dbpassword.json`
 * dosyasına (id -> enc) taşır. config.json artık şifre içermez ve başkalarıyla
 * PAYLAŞILABİLİR; şifreler yalnızca (git'e düşmeyen) dbpassword.json'da durur.
 *
 * Şifre dosyası (dbpassword.json): { "<bağlantı id>": "<enc şifre>" } biçiminde
 * bir haritadır. Global config için ~/.config/databaseMCP/dbpassword.json, proje
 * config için proje kökündeki dbpassword.json (config.json ile aynı dizin)
 * kullanılır. Anahtar, bağlantının `id` alanıdır.
 *
 * Çözüm: her bağlantının şifresi `id`'siyle dbpassword.json'dan okunur; değer
 * "enc:..." ile başladığı için loader'da çözülmez (resolveConnection çözer),
 * düz metne düşürülüp bağlantıda kullanılır.
 *
 * Şema (ortam bazlı gruplandırma): bağlantılar ortam anahtarları altındadır.
 *   { "test": { "connections": { ... } }, "prod": { "connections": { ... } } }
 * Ortam ("test"/"prod") bağlantının environment bilgisini belirler; her
 * bağlantıda ayrı tekrar yazılmasına gerek yoktur.
 *
 * Her bağlantıya insan okuyabileceği uniq bir `id` atanır (isimden bağımsız;
 * örn. "test-x7k2m9"). `id` hem şifre eşlemesinde (dbpassword.json) anahtar
 * hem de config'e yazıldığı için stabil kalır. `id` tanımlı değilse otomatik
 * üretilip config'e yazılır.
 *
 * Geriye uyum: eski düz şema { "connections": { ... } } de kabul edilir; bu
 * durumda environment her bağlantının kendi alanından okunur ve yeni şemaya
 * geçilmesi için bir uyarı verilir.
 *
 * Sunum için loader, ortam gruplarını düz { name -> conn } haritasına çevirir
 * ve her bağlantının environment/id alanlarını ortamanından doldurur. Böylece
 * tüketiciler (server.js) ortam gruplandırmasından habersiz çalışır.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encrypt, decrypt, isEncrypted } from './crypto.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * İnsan okuyabileceği, uniq bağlantı ID'si üretir. İsimden bağımsızdır;
 * ortama bir prefix ekler ve arkına rastgele okunabilir token koyar.
 * Örnek: "test-x7k2m9". Bir kez üretilip config'e yazıldığı için stabil kalır.
 * @param {string} env
 * @returns {string}
 */
function makeReadableId(env) {
  const token = crypto
    .randomBytes(4)
    .toString('base64url')
    .replace(/[^a-z0-9]/gi, '')
    .slice(0, 6)
    .toLowerCase();
  return `${env}-${token}`;
}

/** Varsayılan proje kökündeki config yolu (eski davranış / geriye uyum). */
const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'config.json');

/**
 * Global (kullanıcı seviyesi) config dosyasının varsayılan yolunu döndürür.
 * @returns {string}
 */
function globalConfigPath() {
  const base = process.env.XDG_CONFIG_HOME
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  return path.join(base, 'databaseMCP', 'config.json');
}

/**
 * Proje (yerel) config dosyasının yolunu döndürür.
 *
 * VARSAYILAN: yok (null). Tek doğruluk kaynağı global config'tir
 * (~/.config/databaseMCP/config.json). Proje config'i yalnızca
 * DATABASEMCP_CONFIG ortam değişkeni AÇIKÇA verilirse okunur (opt-in).
 * Böylece proje kökünde kalmış eski/ölü bağlantı tanımları global'i ezmez.
 *
 * @returns {string|null}
 */
function projectConfigPath() {
  return process.env.DATABASEMCP_CONFIG || null;
}

/**
 * Verilen config dosyasının yanındaki şifre dosyasının yolunu döndürür.
 * dbpassword.json: { "<connection id>": "<enc password>" }.
 * @param {string} configPath
 * @returns {string}
 */
function passwordFilePath(configPath) {
  return path.join(path.dirname(configPath), 'dbpassword.json');
}

/**
 * Şifre dosyasını okuyup { id -> enc } haritası olarak döndürür.
 * Dosya yoksa boş nesne döndürür.
 * @param {string} pwPath
 * @returns {Record<string,string>}
 */
function loadPasswordFile(pwPath) {
  if (!fs.existsSync(pwPath)) return {};

  let raw;
  try {
    raw = fs.readFileSync(pwPath, 'utf8');
  } catch (e) {
    throw new Error(`dbpassword dosyası okunamadı: ${pwPath} (${e.message})`);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`dbpassword JSON parse hatası: ${pwPath} (${e.message})`);
  }

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(
      `dbpassword dosyası geçersiz (nesne { id: enc } bekleniyor): ${pwPath}`
    );
  }
  return data;
}

/**
 * Belirtilen dosyadaki bağlantıları okur.
 *
 * Şifre akışı:
 *   - config.json'da hâlâ `password` alanı varsa (eski davranış) -> değer
 *     (düz metinse master anahtarla şifrelenir) dbpassword.json'a (id -> enc)
 *     taşınır ve config.json'dan OUTARILIR.
 *   - yoksa, bağlantının `id`'siyle dbpassword.json'dan şifre okunur.
 *
 * config.json artık şifre içermez; şifreler yalnızca dbpassword.json'da durur.
 *
 * @param {string} configPath
 * @returns {{ connections: object, encrypted: string[], passwordPath: string }}
 */
function loadFileConnections(configPath) {
  if (!configPath) {
    return { connections: {}, encrypted: [], passwordPath: null };
  }

  const pwPath = passwordFilePath(configPath);

  if (!fs.existsSync(configPath)) {
    return { connections: {}, encrypted: [], passwordPath: pwPath };
  }

  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new Error(`config dosyası okunamadı: ${configPath} (${e.message})`);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`config JSON parse hatası: ${configPath} (${e.message})`);
  }

  const connections = {};
  const encrypted = [];
  // Şifreler { id -> enc } haritası. Mevcut dbpassword.json'dan başlar.
  const passwords = loadPasswordFile(pwPath);

  // Değişiklik takibi: hangi dosyalar yeniden yazılacak?
  let configDirty = false;
  let pwDirty = false;

  const writeConfig = () => {
    // config.json artık şifre içermez: yazarken her bağlantıdan password
    // alanını düşürüyoruz. Şifre değeri bellekteki connections nesnesinde ve
    // dbpassword.json'da (enc) durur; bu oturumda çözülüp kullanılabilir.
    const publicData = JSON.parse(JSON.stringify(data));
    const stripConnections = (conns) => {
      if (conns && typeof conns === 'object') {
        for (const c of Object.values(conns)) {
          if (c && typeof c === 'object') delete c.password;
        }
      }
    };
    for (const env of ['test', 'prod']) {
      const block = publicData[env];
      if (block && block.connections) stripConnections(block.connections);
    }
    if (publicData.connections) stripConnections(publicData.connections);
    try {
      fs.writeFileSync(configPath, JSON.stringify(publicData, null, 2) + '\n', 'utf8');
    } catch (e) {
      console.warn(`[config] config.json yazılamadı: ${configPath} (${e.message})`);
    }
  };
  const writePasswords = () => {
    try {
      fs.writeFileSync(pwPath, JSON.stringify(passwords, null, 2) + '\n', 'utf8');
    } catch (e) {
      console.warn(`[config] dbpassword.json yazılamadı: ${pwPath} (${e.message})`);
    }
  };

  /**
   * Bir bağlantıyı normalize et: type/env/id kontrolü + şifre yerleştirme.
   * @param {string} name bağlantı anahtarı (isim)
   * @param {object} conn bağlantı nesnesi (data içindena doğrudan referans)
   * @param {string} env ortam (test | prod)
   */
  const normalize = (name, conn, env) => {
    if (!conn.type || (conn.type !== 'pg' && conn.type !== 'sybase')) {
      throw new Error(`"${name}" bağlantısında "type" alanı zorunlu (pg | sybase).`);
    }
    // Ortam, bağlantının environment bilgisini belirler.
    conn.environment = env;
    // İnsan okuyabileceği uniq ID atanır (yoksa üret; şifre eşlemesi anahtarı).
    if (!conn.id) {
      conn.id = makeReadableId(env);
      configDirty = true;
    }
    // Şifre: config.json'daysa dbpassword.json'a taşı (ama bu oturumda
    // kullanabilmek için bellekte enc olarak bırak; config.json yazılırken
    // şifre alanı düşülecek). Yoksa id ile dbpassword.json'dan oku.
    if (typeof conn.password === 'string' && conn.password !== '') {
      const enc = isEncrypted(conn.password) ? conn.password : encrypt(conn.password);
      if (passwords[conn.id] !== enc) {
        passwords[conn.id] = enc;
        pwDirty = true;
      }
      conn.password = enc; // bellekte enc kalır; resolveConnection çözer
      encrypted.push(conn.id);
      configDirty = true; // config.json'dan şifre çıkarılacak (writeConfig düşürür)
    } else if (Object.prototype.hasOwnProperty.call(passwords, conn.id)) {
      // enc değeri; çözümü resolveConnection'da yapılır.
      conn.password = passwords[conn.id];
    } else {
      // Şifre kaydı yoksa boş şifre kabul edilir (ör. test VT'si şifresiz).
      // undefined bırakmak sürücülerde (özellikle node-sybase spawn args)
      // hataya yol açar; bu yüzden açıkça '' kullanılır.
      conn.password = '';
    }
    connections[name] = conn;
  };

  // Yeni şema: ortam anahtarları (test / prod) altinda connections.
  for (const env of ['test', 'prod']) {
    const envBlock = data[env];
    if (!envBlock) continue;
    const conns = envBlock.connections || {};
    for (const [name, conn] of Object.entries(conns)) {
      normalize(name, conn, env);
    }
  }

  // Eski düz şema (geriye uyum): connections + her biri environment alanlı.
  if (data.connections) {
    console.warn(
      '[config] Eski düz "connections" şeması algılandı. Yeni ortam bazlı şemaya geçin: ' +
        '{ "test": { "connections": {...} }, "prod": { "connections": {...} } }.'
    );
    for (const [name, conn] of Object.entries(data.connections)) {
      if (!conn.environment || (conn.environment !== 'test' && conn.environment !== 'prod')) {
        throw new Error(`"${name}" bağlantısında "environment" alanı zorunlu (test | prod).`);
      }
      normalize(name, conn, conn.environment);
    }
  }

  // Değişiklikleri yaz (önce şifre dosyası, sonra config).
  if (pwDirty) writePasswords();
  if (configDirty) writeConfig();

  return { connections, encrypted, passwordPath: pwPath };
}

/**
 * Bağlantıları yükler.
 *
 * Varsayılan olarak SADECE global config okunur. Proje config'i yalnızca
 * DATABASEMCP_CONFIG verilmişse okunur ve aynı adlı global bağlantıları ezer.
 *
 * @returns {{
 *   connections: object,
 *   globalConfigPath: string,
 *   projectConfigPath: string|null,
 *   encrypted: string[],
 * }}
 */
function loadConfig() {
  const gPath = globalConfigPath();
  const pPath = projectConfigPath();

  const global = loadFileConnections(gPath);
  const project = loadFileConnections(pPath);

  // Proje (yalnızca opt-in) globalin üzerine yazar.
  const connections = { ...global.connections, ...project.connections };

  return {
    connections,
    globalConfigPath: gPath,
    projectConfigPath: pPath,
    configPath: pPath || gPath, // geriye uyum
    encrypted: [...global.encrypted, ...project.encrypted],
  };
}

/**
 * Bağlantı tipine göre varsayılan karakter kümesini (kod seti) döndürür.
 * Sybase ASE varsayılanı cp1254 (Türkçe), diğerleri UTF-8'dir.
 * @param {string} [type]
 * @returns {string}
 */
function defaultCharset(type) {
  return type === 'sybase' ? 'cp1254' : 'UTF-8';
}

/**
 * Şifreli şifreyi çözerek bağlantı nesnesini döndürür.
 *
 * Ayrıca sürücülerin beklediği alan adlarını normalize eder:
 *   - `database` -> `dbname` (Sybase sarmalısı `dbname` bekler)
 *   - `user`     -> `username`
 *   - `charset`  -> tip yoksa varsayılan (sybase: cp1254, diğerleri: UTF-8)
 * Böylece config'te tek bir alan adı yeterlidir.
 *
 * @param {object} conn
 * @returns {object}
 */
function resolveConnection(conn) {
  const resolved = { ...conn };
  if (typeof resolved.password === 'string' && isEncrypted(resolved.password)) {
    resolved.password = decrypt(resolved.password);
  }
  if (resolved.password == null) {
    resolved.password = '';
  }
  if (!resolved.dbname && resolved.database) {
    resolved.dbname = resolved.database;
  }
  if (!resolved.username && resolved.user) {
    resolved.username = resolved.user;
  }
  if (!resolved.charset) {
    resolved.charset = defaultCharset(resolved.type);
  }
  return resolved;
}

/* ------------------------------------------------------------------ *
 * Bağlantı yazma / silme / test (web arayüzü "Erişimler" ekranı)
 * ------------------------------------------------------------------ */

/**
 * Config dosyasını ham JSON olarak okur. Dosya yoksa boş nesne döndürür.
 * @param {string} configPath
 * @returns {object}
 */
function readRawConfig(configPath) {
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, 'utf8');
  if (!raw.trim()) return {};
  const data = JSON.parse(raw);
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`config dosyası geçersiz (nesne bekleniyor): ${configPath}`);
  }
  return data;
}

/**
 * JSON dosyasını atomik olarak yazar (önce .tmp, sonra rename).
 * @param {string} filePath
 * @param {object} data
 */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Config içinde bir bağlantıyı adıyla arar (yeni ortam şeması + eski düz şema).
 * @param {object} data
 * @param {string} name
 * @returns {{ env: string, conn: object, flat?: boolean }|null}
 */
function findConnection(data, name) {
  for (const env of ['test', 'prod']) {
    const conn = data?.[env]?.connections?.[name];
    if (conn) return { env, conn };
  }
  const flat = data?.connections?.[name];
  if (flat) {
    return { env: flat.environment === 'prod' ? 'prod' : 'test', conn: flat, flat: true };
  }
  return null;
}

/**
 * Bir bağlantının id'sinin başka bir bağlantıda kullanılıp kullanılmadığını
 * kontrol eder (şifre kaydını silmeden önce).
 * @param {object} data
 * @param {string} id
 * @param {string} exceptName
 * @returns {boolean}
 */
function idInUse(data, id, exceptName) {
  const scan = (conns) => {
    for (const [name, c] of Object.entries(conns || {})) {
      if (name !== exceptName && c && c.id === id) return true;
    }
    return false;
  };
  for (const env of ['test', 'prod']) {
    if (scan(data?.[env]?.connections)) return true;
  }
  return scan(data?.connections);
}

/**
 * Bağlantı ekler veya günceller. Şifre dbpassword.json'a şifreli yazılır;
 * config.json'a asla düz metin şifre yazılmaz.
 *
 * @param {object} input
 * @param {string} input.name          bağlantı adı (zorunlu)
 * @param {string} [input.originalName] yeniden adlandırmada eski ad
 * @param {'test'|'prod'} [input.environment]
 * @param {'pg'|'sybase'} input.type
 * @param {string} input.host
 * @param {number|string} input.port
 * @param {string} input.dbname
 * @param {string} input.username
 * @param {string} [input.charset]     kod seti (varsayılan: sybase cp1254, diğerleri UTF-8)
 * @param {string} [input.password]    boş bırakılırsa mevcut şifre korunur
 * @returns {object} kaydedilen bağlantının şifresiz görünümü
 */
function saveConnection(input = {}) {
  const configPath = globalConfigPath();
  const pwPath = passwordFilePath(configPath);
  const data = readRawConfig(configPath);
  const passwords = loadPasswordFile(pwPath);

  const name = String(input.name ?? '').trim();
  if (!name) throw new Error('Bağlantı adı zorunlu.');
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error('Bağlantı adı yalnızca harf, rakam, "_", "." ve "-" içerebilir.');
  }

  const environment = input.environment === 'prod' ? 'prod' : 'test';
  const type = input.type;
  if (type !== 'pg' && type !== 'sybase') {
    throw new Error('Bağlantı tipi "pg" veya "sybase" olmalı.');
  }
  const host = String(input.host ?? '').trim();
  if (!host) throw new Error('Sunucu (host) zorunlu.');
  const port = Number(input.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('Port geçersiz (1-65535).');
  }
  const dbname = String(input.dbname ?? input.database ?? '').trim();
  if (!dbname) throw new Error('Veritabanı adı (dbname) zorunlu.');
  const username = String(input.username ?? input.user ?? '').trim();
  if (!username) throw new Error('Kullanıcı adı (username) zorunlu.');

  const charset = String(input.charset ?? '').trim() || defaultCharset(type);

  const originalName = input.originalName ? String(input.originalName).trim() : name;
  const existing = findConnection(data, originalName);

  // Aynı ad başka bir kayıtta kullanılıyorsa (ve taşınmıyorsa) reddet.
  const clash = findConnection(data, name);
  if (clash && (!existing || clash.conn !== existing.conn)) {
    throw new Error(`"${name}" adlı bağlantı zaten var.`);
  }

  const id = existing?.conn?.id || input.id || makeReadableId(environment);

  // Eski kaydı kaldır (ad veya ortam değişmiş olabilir).
  if (existing) {
    if (existing.flat) delete data.connections[originalName];
    else delete data[existing.env].connections[originalName];
  }

  data[environment] = data[environment] || {};
  data[environment].connections = data[environment].connections || {};
  data[environment].connections[name] = {
    type,
    id,
    host,
    port,
    dbname,
    username,
    charset,
    environment,
  };

  const password = typeof input.password === 'string' ? input.password : '';
  if (password !== '') {
    passwords[id] = isEncrypted(password) ? password : encrypt(password);
  }

  writeJsonAtomic(configPath, data);
  writeJsonAtomic(pwPath, passwords);

  return {
    name,
    ...data[environment].connections[name],
    hasPassword: Object.prototype.hasOwnProperty.call(passwords, id),
  };
}

/**
 * Bağlantıyı siler. Şifresi başka bağlantıda kullanılmıyorsa
 * dbpassword.json'dan da kaldırılır.
 * @param {string} name
 * @returns {{ ok: true, name: string, id: string|null }}
 */
function deleteConnection(name) {
  const configPath = globalConfigPath();
  const pwPath = passwordFilePath(configPath);
  const data = readRawConfig(configPath);
  const passwords = loadPasswordFile(pwPath);

  const found = findConnection(data, name);
  if (!found) throw new Error(`Bağlantı bulunamadı: ${name}`);

  if (found.flat) delete data.connections[name];
  else delete data[found.env].connections[name];

  const id = found.conn?.id || null;
  if (id && !idInUse(data, id, name)) delete passwords[id];

  writeJsonAtomic(configPath, data);
  writeJsonAtomic(pwPath, passwords);

  return { ok: true, name, id };
}

/**
 * Bağlantıyı test eder (gerçek ping). Kayıtlı bir bağlantı adı verilebilir;
 * form alanları verilirse bunlar kayıtlı değerin üzerine yazar. Şifre boş
 * bırakılırsa kayıtlı şifre kullanılır.
 *
 * @param {object} input
 * @returns {Promise<{ ok: true, type: string, durationMs: number, server: string|null }>}
 */
async function testConnection(input = {}) {
  let base = {};
  const lookupName = input.originalName || input.name;
  if (lookupName) {
    const { connections } = loadConfig();
    if (connections[lookupName]) {
      base = connections[lookupName];
    } else if (!input.host) {
      throw new Error(`Bağlantı bulunamadı: ${lookupName}`);
    }
  }

  const merged = { ...base };
  if (input.type) merged.type = input.type;
  if (input.host) merged.host = input.host;
  if (input.port) merged.port = Number(input.port);
  if (input.dbname || input.database) merged.dbname = input.dbname || input.database;
  if (input.username || input.user) merged.username = input.username || input.user;
  if (input.charset) merged.charset = input.charset;
  if (typeof input.password === 'string' && input.password !== '') {
    merged.password = input.password;
  }

  const conn = resolveConnection(merged);
  if (!conn.type) throw new Error('Bağlantı tipi belirtilmedi.');
  if (!conn.host) throw new Error('Sunucu (host) belirtilmedi.');

  const startedAt = Date.now();

  if (conn.type === 'sybase') {
    const { SybaseManager } = await import('./mcp/db/sybase.mjs');
    const name = conn.id || 'test';
    const db = new SybaseManager([{ ...conn, name }]);
    // Test için daha kısa zaman aşımı: yanlış şifre/erişilemeyen sunucu
    // kullanıcıyı 30 sn bekletmesin.
    db.timeoutMs = Number(process.env.DATABASEMCP_TEST_TIMEOUT_MS) || 10000;
    try {
      const r = await db.query(name, 'SELECT @@version AS version', 1);
      return {
        ok: true,
        type: 'sybase',
        durationMs: Date.now() - startedAt,
        server: r?.rows?.[0]?.version || null,
      };
    } finally {
      db.close();
    }
  }

  if (conn.type === 'pg') {
    const { PgManager } = await import('./mcp/db/pg.mjs');
    const db = new PgManager(conn);
    await db.connect();
    try {
      const r = await db.query('SELECT version() AS version', 1);
      return {
        ok: true,
        type: 'pg',
        durationMs: Date.now() - startedAt,
        server: r?.rows?.[0]?.version || null,
      };
    } finally {
      await db.disconnect();
    }
  }

  throw new Error(`Desteklenmeyen VT tipi: ${conn.type}`);
}

export {
  loadConfig,
  resolveConnection,
  defaultCharset,
  globalConfigPath,
  projectConfigPath,
  DEFAULT_CONFIG_PATH,
  saveConnection,
  deleteConnection,
  testConnection,
};
