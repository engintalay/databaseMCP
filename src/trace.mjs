/**
 * Hafif işlem izleme (ring buffer) — web arayüzü "İşlem Günlüğü" ekranı.
 *
 * Amaç: sorgu/şema/plan/HTTP işlemlerinin süre, bağlantı, satır sayısı ve
 * hata bilgisini düşük maliyetle bellekte tutmak. Hassas veri yazılmaz:
 * şifreler hiç alınmaz, SQL string literal'leri maskelenir ve kısaltılır,
 * sonuç satırları loglanmaz.
 *
 * Ortam değişkenleri:
 *   DATABASEMCP_DEBUG=1        -> ayrıntılı satırları stderr'e de yazar
 *   DATABASEMCP_TRACE_MAX=500  -> ring buffer kapasitesi
 *   DATABASEMCP_TRACE_SQL_MAX=300 -> SQL önizleme uzunluğu
 */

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
