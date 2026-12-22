/**
 * Hafif işlem izleme (ring buffer) — web arayüzü "İşlem Günlüğü" ekranı.
 *
 * Amaç: sorgu/şema/plan/HTTP işlemlerinin süre, bağlantı, satır sayısı ve
 * hata bilgisini düşük maliyetle bellekte tutmak. Hassas veri yazılmaz:
 * şifreler hiç alınmaz, SQL string literal'leri maskelenir ve kısaltılır,
 * sonuç satırları loglanmaz.
 *
 * Aynı kayıtlar ayrıca debug/güvenlik amaçlı KALICI dosyaya yazılır:
 * ayar klasörünün altında `logs/audit-<gün>.log` (her satırda tarih, oturum
 * bilgisi/başlığı, VT, sorgu, başarı, süre ve satır sayısı). Yazma hatası
 * asla işlemi bozmaz.
 *
 * Ortam değişkenleri:
 *   DATABASEMCP_DEBUG=1        -> ayrıntılı satırları stderr'e de yazar
 *   DATABASEMCP_TRACE_MAX=500  -> ring buffer kapasitesi
 *   DATABASEMCP_TRACE_SQL_MAX=300 -> SQL önizleme uzunluğu
 *   DATABASEMCP_AUDIT_LOG=0    -> kalıcı dosya günlüğünü kapatır (varsayılan: açık)
 *   DATABASEMCP_AUDIT_LOG_DIR  -> günlük dizini (varsayılan: <ayar klasörü>/logs)
 *   DATABASEMCP_SESSION_TITLE  -> oturum başlığı (varsayılan: web/mcp + pid)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX = Math.max(50, Number(process.env.DATABASEMCP_TRACE_MAX) || 500);
const SQL_MAX = Math.max(80, Number(process.env.DATABASEMCP_TRACE_SQL_MAX) || 300);

/** @type {Array<object>} */
const entries = [];
let nextId = 1;

export function isDebugEnabled() {
  const v = String(process.env.DATABASEMCP_DEBUG || '').toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function truncate(value, max) {
  const s = String(value == null ? '' : value);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * SQL'i loglamaya güvenli hale getirir: string literal'leri maskeler,
 * boşlukları sadeleştirir ve kısaltır.
 * @param {*} sql
 * @param {number} [max]
 * @returns {string|null}
 */
export function sanitizeSql(sql, max = SQL_MAX) {
  if (sql == null) return null;
  let s = String(sql).replace(/\s+/g, ' ').trim();
  // Tek tırnaklı string literal'ler ('' kaçışı dahil) -> '?'
  s = s.replace(/'(?:''|[^'])*'/g, "'?'");
  if (s.length > max) s = `${s.slice(0, max)}…`;
  return s;
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return null;
  return steps.slice(0, 20).map((s) => ({
    name: String(s?.name || ''),
    durationMs: Number.isFinite(Number(s?.durationMs)) ? Number(s.durationMs) : null,
    ok: s?.ok !== false,
    detail: s?.detail ? truncate(s.detail, 300) : null,
  }));
}

/* ---------------- kalıcı audit log (dosya) ---------------- */

/** Audit log varsayılan açık; DATABASEMCP_AUDIT_LOG=0 ile kapatılır. */
const AUDIT_DISABLED = ['0', 'false', 'off', 'no'].includes(
  String(process.env.DATABASEMCP_AUDIT_LOG || '').trim().toLowerCase(),
);

export function isAuditLogEnabled() {
  return !AUDIT_DISABLED;
}

/** Ayar klasörü (config ile aynı: XDG_CONFIG_HOME yoksa ~/.config) + databaseMCP. */
function auditLogDir() {
  if (process.env.DATABASEMCP_AUDIT_LOG_DIR) return process.env.DATABASEMCP_AUDIT_LOG_DIR;
  const base = process.env.XDG_CONFIG_HOME
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  return path.join(base, 'databaseMCP', 'logs');
}

function defaultSessionTitle() {
  const entry = path.basename(process.argv[1] || '');
  let kind = 'databaseMCP';
  if (entry === 'stdio.mjs' || entry === 'server.js') kind = 'mcp';
  else if (entry === 'server.mjs') kind = 'web';
  return `${kind} pid=${process.pid}`;
}

/** Bu sürecin oturum bilgisi (dosya başlığı ve her satırda taşınır). */
const SESSION = {
  id: randomUUID(),
  title: (process.env.DATABASEMCP_SESSION_TITLE || '').trim() || defaultSessionTitle(),
  startedAt: new Date().toISOString(),
  pid: process.pid,
};

export function getSessionInfo() {
  return { ...SESSION, shortId: SESSION.id.slice(0, 8) };
}

let auditDirReady = false;
let sessionHeaderWritten = false;

function auditQuote(value) {
  return JSON.stringify(String(value));
}

function auditAppend(line, ts) {
  if (AUDIT_DISABLED) return;
  try {
    const dir = auditLogDir();
    if (!auditDirReady) {
      fs.mkdirSync(dir, { recursive: true });
      auditDirReady = true;
    }
    const file = path.join(dir, `audit-${String(ts).slice(0, 10)}.log`);
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch {
    /* günlük yazılamazsa işlem etkilenmez */
  }
}

function writeAuditLine(e) {
  if (AUDIT_DISABLED) return;
  if (!sessionHeaderWritten) {
    auditAppend(
      `${e.ts} SESSION_START sid=${SESSION.id} title=${auditQuote(SESSION.title)}`
      + ` pid=${SESSION.pid} host=${auditQuote(os.hostname())} cwd=${auditQuote(process.cwd())}`,
      e.ts,
    );
    sessionHeaderWritten = true;
  }
  const parts = [
    e.ts,
    `session=${auditQuote(SESSION.title)}`,
    `sid=${SESSION.id.slice(0, 8)}`,
    `${e.kind}/${e.op || '-'}`,
    `ok=${e.success}`,
    `conn=${e.connection ?? '-'}`,
    `db=${e.database ?? '-'}`,
    `type=${e.type ?? '-'}`,
    `dur=${e.durationMs ?? '-'}ms`,
    `rows=${e.rowCount ?? '-'}`,
  ];
  if (e.sql) parts.push(`sql=${auditQuote(e.sql)}`);
  if (e.error) parts.push(`err=${auditQuote(e.error)}`);
  if (e.meta) {
    try {
      parts.push(`meta=${auditQuote(JSON.stringify(e.meta))}`);
    } catch {
      /* meta yazılamazsa atla */
    }
  }
  auditAppend(parts.join(' '), e.ts);
}

/**
 * Bir işlem kaydı ekler. Hata fırlatmaz (loglama sorguyu bozmamalı).
 * @param {object} entry
 * @returns {object}
 */
export function recordTrace(entry = {}) {
  const e = {
    id: nextId++,
    ts: new Date().toISOString(),
    kind: entry.kind || 'op',
    op: entry.op || '',
    connection: entry.connection ?? null,
    database: entry.database ?? null,
    type: entry.type ?? null,
    durationMs: Number.isFinite(Number(entry.durationMs)) ? Number(entry.durationMs) : null,
    success: entry.success !== false,
    rowCount: entry.rowCount ?? null,
    error: entry.error ? truncate(entry.error, 500) : null,
    sql: entry.sql ? sanitizeSql(entry.sql) : null,
    steps: normalizeSteps(entry.steps),
    meta: entry.meta && typeof entry.meta === 'object' ? entry.meta : null,
  };
  entries.push(e);
  if (entries.length > MAX) entries.splice(0, entries.length - MAX);

  // Kalıcı audit logu (dosya). Hata fırlatmaz.
  try {
    writeAuditLine(e);
  } catch {
    /* günlük yazılamazsa işlem etkilenmez */
  }

  if (isDebugEnabled()) {
    const parts = [
      `[trace] ${e.ts}`,
      `${e.kind}/${e.op}`,
      `conn=${e.connection ?? '-'}`,
      `db=${e.database ?? '-'}`,
      `${e.durationMs ?? '-'}ms`,
      `ok=${e.success}`,
    ];
    if (e.rowCount != null) parts.push(`rows=${e.rowCount}`);
    if (e.error) parts.push(`err=${e.error}`);
    if (e.sql) parts.push(`sql=${e.sql}`);
    try {
      process.stderr.write(`${parts.join(' ')}\n`);
    } catch {
      /* stderr yazılamazsa yut */
    }
  }
  return e;
}

/**
 * Kayıtları filtreli döndürür (eskiden yeniye).
 * @param {object} [opts]
 */
export function getTrace(opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), MAX);
  const sinceId = Number(opts.sinceId) || 0;
  const kind = opts.kind && opts.kind !== 'all' ? String(opts.kind) : null;
  const connection = opts.connection ? String(opts.connection) : null;
  const errorsOnly = opts.errorsOnly === true || opts.errorsOnly === '1' || opts.errorsOnly === 'true';
  const q = opts.q ? String(opts.q).toLowerCase() : null;

  let list = entries;
  if (sinceId) list = list.filter((e) => e.id > sinceId);
  if (kind) list = list.filter((e) => e.kind === kind);
  if (connection) list = list.filter((e) => e.connection === connection);
  if (errorsOnly) list = list.filter((e) => !e.success);
  if (q) list = list.filter((e) => JSON.stringify(e).toLowerCase().includes(q));

  const total = list.length;
  if (list.length > limit) list = list.slice(list.length - limit);
  return { debugEnabled: isDebugEnabled(), max: MAX, total, entries: list };
}

export function clearTrace() {
  entries.length = 0;
  return { ok: true };
}
