/**
 * databaseMCP — ilişki yazma katmanı.
 *
 * İlişkilerin tek kaynağı ~/.config/databaseMCP/schema.yaml'dır. Bu modül:
 *   1. Arayüzden gelen ilişkileri YAML'a YORUM SATIRLARINI KORUYARAK yazar
 *      (dosya baştan dump edilmez; yalnızca ilgili blok metin olarak düzenlenir).
 *   2. Çalıştırılan SQL'lerdeki JOIN ... ON eşleşmelerini tespit edip
 *      `source: detected` olarak kaydeder. Bunlar "kesin" sayılmaz; arayüzde
 *      tahmin olarak görünür ve hiçbir işlem onlara dayanmaz.
 *
 * Kural: `source: verified` + `confidence: high` -> kesin. Diğerleri tahmin.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, resolveConnection } from '../config.mjs';
import {
  schemaYamlPath,
  loadSchemaYaml,
  yamlForConnection,
  invalidateSchemaYaml,
  clearSchemaCache,
} from './schema.mjs';

const VALID_CONFIDENCE = new Set(['high', 'medium', 'low']);
const VALID_SOURCE = new Set(['verified', 'tentative', 'detected', 'inferred']);

/** SQL anahtar sözcükleri — tablo takma adı sanılmaması için. */
const SQL_KEYWORDS = new Set([
  'on', 'where', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross',
  'group', 'order', 'having', 'union', 'set', 'select', 'from', 'as', 'and',
  'or', 'not', 'exists', 'in', 'values', 'into', 'update', 'delete', 'insert',
  'top', 'distinct', 'case', 'when', 'then', 'else', 'end', 'is', 'null',
  'like', 'between', 'by', 'with', 'over', 'partition', 'all', 'any', 'some',
]);

/** Satır girintisi. */
function indentOf(line) {
  const m = /^(\s*)/.exec(line);
  return m ? m[1].length : 0;
}

/** YAML anahtarını regex için kaçırır. */
function escRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Belirli girintide bir anahtar bloğu arar.
 * @param {string[]} lines
 * @param {number} start
 * @param {number} end
 * @param {number} indent
 * @param {string} key
 * @returns {{keyLine:number,start:number,end:number}|null}
 */
function findBlock(lines, start, end, indent, key) {
  const re = new RegExp(`^ {${indent}}["']?${escRe(key)}["']?\\s*:\\s*(?:#.*)?$`, 'i');
  for (let i = start; i < end; i++) {
    if (!re.test(lines[i])) continue;
    let j = i + 1;
    while (j < end) {
      const line = lines[j];
      if (line.trim() === '') { j++; continue; }
      if (indentOf(line) <= indent) break;
      j++;
    }
    return { keyLine: i, start: i + 1, end: j };
  }
  return null;
}

/** Blok sonundaki boş satırların önüne ekleme noktası verir. */
function insertPoint(lines, start, end) {
  let i = end;
  while (i > start && lines[i - 1].trim() === '') i--;
  return i;
}

/** YAML skaleri (gerekirse tırnaklı). */
function yamlScalar(v) {
  const s = String(v);
  if (/^[A-Za-z_][\w$#]*$/.test(s)) return s;
  return JSON.stringify(s);
}

/** Tek satırlık ilişki öğesi üretir. */
function relationLine(rel, indent) {
  const parts = [
    `via: ${yamlScalar(rel.via)}`,
    `to: ${yamlScalar(rel.to)}`,
  ];
  // Hedef kolon kaynakla aynı değilse ayrıca yazılır.
  if (rel.toVia && String(rel.toVia).toUpperCase() !== String(rel.via).toUpperCase()) {
    parts.push(`toVia: ${yamlScalar(rel.toVia)}`);
  }
  parts.push(`confidence: ${rel.confidence}`, `source: ${rel.source}`);
  if (rel.note) parts.push(`note: ${JSON.stringify(rel.note)}`);
  return `${' '.repeat(indent)}- {${parts.join(', ')}}`;
}

/** Bir ilişki öğesinin metninden via/to/toVia çıkarır. */
function parseItem(text) {
  const via = /\bvia:\s*["']?([^"',}\s]+)/i.exec(text);
  const to = /\bto:\s*["']?([^"',}\s]+)/i.exec(text);
  const toVia = /\btoVia:\s*["']?([^"',}\s]+)/i.exec(text);
  const source = /\bsource:\s*["']?([^"',}\s]+)/i.exec(text);
  const confidence = /\bconfidence:\s*["']?([^"',}\s]+)/i.exec(text);
  return {
    via: via ? via[1] : null,
    to: to ? to[1] : null,
    toVia: toVia ? toVia[1] : null,
    source: source ? source[1] : null,
    confidence: confidence ? confidence[1] : null,
  };
}

/**
 * relationships listesindeki öğe aralıklarını bulur.
 * @param {string[]} lines
 * @param {{start:number,end:number}} block
 * @returns {Array<{start:number,end:number,text:string}>}
 */
function listItems(lines, block) {
  const items = [];
  let cur = null;
  for (let i = block.start; i < block.end; i++) {
    const line = lines[i];
    if (/^\s*-\s/.test(line)) {
      if (cur) items.push(cur);
      cur = { start: i, end: i + 1, text: line };
    } else if (cur && line.trim() !== '' && indentOf(line) > indentOf(lines[cur.start])) {
      cur.end = i + 1;
      cur.text += '\n' + line;
    } else if (cur && line.trim() === '') {
      cur.end = i + 1;
    } else if (cur) {
      items.push(cur);
      cur = null;
    }
  }
  if (cur) items.push(cur);
  return items;
}

/**
 * YAML metnine ilişki ekler/günceller (yorumları korur).
 * @param {string} text
 * @param {{env:string, connection?:string, from:string, via:string, to:string,
 *          confidence:string, source:string, note?:string}} rel
 * @returns {string}
 */
export function applyRelationToYaml(text, rel) {
  const lines = text.split('\n');
  const env = rel.env || 'test';
  const itemIndent = 10;

  const dbBlock = findBlock(lines, 0, lines.length, 0, 'databases');
  if (!dbBlock) {
    const block = [
      'databases:',
      `  ${env}:`,
      ...(rel.connection ? [`    connection: ${yamlScalar(rel.connection)}`] : []),
      '    tables:',
      `      ${rel.from}:`,
      '        relationships:',
      relationLine(rel, itemIndent),
    ];
    const at = insertPoint(lines, 0, lines.length);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  let envBlock = findBlock(lines, dbBlock.start, dbBlock.end, 2, env);
  if (!envBlock) {
    const block = [
      `  ${env}:`,
      ...(rel.connection ? [`    connection: ${yamlScalar(rel.connection)}`] : []),
      '    tables:',
      `      ${rel.from}:`,
      '        relationships:',
      relationLine(rel, itemIndent),
    ];
    const at = insertPoint(lines, dbBlock.start, dbBlock.end);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  let tablesBlock = findBlock(lines, envBlock.start, envBlock.end, 4, 'tables');
  if (!tablesBlock) {
    const block = [
      '    tables:',
      `      ${rel.from}:`,
      '        relationships:',
      relationLine(rel, itemIndent),
    ];
    const at = insertPoint(lines, envBlock.start, envBlock.end);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  const tableBlock = findBlock(lines, tablesBlock.start, tablesBlock.end, 6, rel.from);
  if (!tableBlock) {
    const block = [
      `      ${rel.from}:`,
      '        relationships:',
      relationLine(rel, itemIndent),
    ];
    const at = insertPoint(lines, tablesBlock.start, tablesBlock.end);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  const relBlock = findBlock(lines, tableBlock.start, tableBlock.end, 8, 'relationships');
  if (!relBlock) {
    const block = ['        relationships:', relationLine(rel, itemIndent)];
    const at = insertPoint(lines, tableBlock.start, tableBlock.end);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  const items = listItems(lines, relBlock);
  const same = items.find((it) => {
    const p = parseItem(it.text);
    if (!p.via || !p.to) return false;
    const pToVia = p.toVia || p.via;
    const rToVia = rel.toVia || rel.via;
    return p.via.toUpperCase() === String(rel.via).toUpperCase()
      && p.to.toUpperCase() === String(rel.to).toUpperCase()
      && pToVia.toUpperCase() === String(rToVia).toUpperCase();
  });

  if (same) {
    // Var olan kaydı doğrulanmışsa tahminle ezme.
    const p = parseItem(same.text);
    const existingVerified = p.source === 'verified' && p.confidence === 'high';
    const incomingVerified = rel.source === 'verified' && rel.confidence === 'high';
    if (existingVerified && !incomingVerified) return text;
    lines.splice(same.start, same.end - same.start, relationLine(rel, itemIndent));
    return lines.join('\n');
  }

  const at = insertPoint(lines, relBlock.start, relBlock.end);
  lines.splice(at, 0, relationLine(rel, itemIndent));
  return lines.join('\n');
}

/** Dosyayı atomik yazar. */
function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Girdiyi doğrular ve normalize eder. */
function normalizeRelation(input) {
  const from = String(input?.from || '').trim();
  const via = String(input?.via || '').trim();
  const to = String(input?.to || '').trim();
  const toViaRaw = String(input?.toVia || '').trim();
  if (!from) throw new Error('Kaynak tablo (from) gerekli.');
  if (!via) throw new Error('Kaynak kolon (via) gerekli.');
  if (!to) throw new Error('Hedef tablo (to) gerekli.');
  if (from.toUpperCase() === to.toUpperCase()) {
    throw new Error('Kaynak ve hedef tablo aynı olamaz.');
  }
  const confidence = String(input?.confidence || 'high').toLowerCase();
  if (!VALID_CONFIDENCE.has(confidence)) {
    throw new Error(`Geçersiz confidence: ${confidence} (high/medium/low).`);
  }
  const source = String(input?.source || 'verified').toLowerCase();
  if (!VALID_SOURCE.has(source)) {
    throw new Error(`Geçersiz source: ${source} (verified/tentative/detected/inferred).`);
  }
  return {
    from,
    via,
    to,
    toVia: toViaRaw || via,
    confidence,
    source,
    note: input?.note ? String(input.note).trim() : null,
  };
}

/**
 * Bağlantı için schema.yaml ortam bloğunu çözer.
 * @param {string} connectionName
 */
function resolveEnv(connectionName) {
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const { env } = yamlForConnection(connectionName, conn);
  return { env: env || conn.environment || 'test', conn };
}

/**
 * İlişkileri schema.yaml'a yazar (tek okuma/tek yazma).
 * @param {string} connectionName
 * @param {Array<object>} relations
 * @returns {Array<object>} yazılan ilişkiler
 */
export function saveRelations(connectionName, relations) {
  const { env, conn } = resolveEnv(connectionName);
  const filePath = schemaYamlPath();
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    text = 'version: 1\ndatabases:\n';
  }

  const saved = [];
  for (const input of relations) {
    const rel = normalizeRelation(input);
    text = applyRelationToYaml(text, { ...rel, env, connection: connectionName });
    saved.push({ ...rel, env });
  }

  writeFileAtomic(filePath, text);
  invalidateSchemaYaml();
  clearSchemaCache(connectionName, null);
  return saved;
}

/**
 * Tek ilişki ekler/günceller.
 * @param {object} input { connection, from, via, to, confidence, source, note }
 */
export function addRelation(input) {
  const connection = String(input?.connection || '').trim();
  if (!connection) throw new Error('connection gerekli.');
  const [saved] = saveRelations(connection, [input]);
  return saved;
}

/* ---------------- SQL'den ilişki tespiti ---------------- */

/** Yorumları ve string sabitlerini temizler. */
function stripSql(sql) {
  return String(sql)
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/**
 * SQL içindeki JOIN ... ON eşleşmelerinden ilişki çıkarır.
 * Yalnızca `alias.kolon = alias.kolon` biçimi; tablo adları takma adlardan çözülür.
 * @param {string} sql
 * @returns {Array<{from:string, via:string, to:string}>}
 */
export function parseJoinRelations(sql) {
  const s = stripSql(sql);
  const aliases = new Map();

  const tableRe = /\b(?:from|join)\s+([A-Za-z_][\w$#]*(?:\.[A-Za-z_][\w$#]*)?)(?:\s+(?:as\s+)?([A-Za-z_][\w$#]*))?/gi;
  let m;
  while ((m = tableRe.exec(s))) {
    const full = m[1];
    const table = full.includes('.') ? full.split('.').pop() : full;
    let alias = m[2];
    if (alias && SQL_KEYWORDS.has(alias.toLowerCase())) alias = null;
    aliases.set((alias || table).toUpperCase(), table);
    aliases.set(table.toUpperCase(), table);
  }

  const out = [];
  const seen = new Set();
  const eqRe = /\b([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)\s*=\s*([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)\b/g;
  while ((m = eqRe.exec(s))) {
    const t1 = aliases.get(m[1].toUpperCase());
    const t2 = aliases.get(m[3].toUpperCase());
    if (!t1 || !t2) continue;
    if (t1.toUpperCase() === t2.toUpperCase()) continue;
    if (/^sys/i.test(t1) || /^sys/i.test(t2)) continue;
    const key = `${t1}|${m[2]}|${t2}|${m[4]}`.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ from: t1, via: m[2], to: t2, toVia: m[4] });
  }
  return out;
}

/**
 * Çalıştırılan SQL'de tespit edilen ilişkileri schema.yaml'a ekler.
 * Var olan kayıtlar (özellikle doğrulanmışlar) korunur; yalnızca yeni
 * eşleşmeler `source: detected`, `confidence: medium` olarak yazılır.
 * @param {{connection:string, sql:string}} input
 * @returns {Array<object>} eklenen ilişkiler
 */
export function recordDetectedRelations({ connection, sql }) {
  if (!connection || !sql) return [];
  const found = parseJoinRelations(sql);
  if (!found.length) return [];

  const { connections } = loadConfig();
  const raw = connections[connection];
  if (!raw) return [];
  const conn = resolveConnection(raw);
  const { db } = yamlForConnection(connection, conn);

  const existing = new Set();
  for (const [table, def] of Object.entries(db?.tables || {})) {
    for (const rel of def?.relationships || []) {
      if (!rel?.to) continue;
      existing.add(
        `${table}|${rel.via || ''}|${rel.to}|${rel.toVia || rel.via || ''}`.toUpperCase(),
      );
    }
  }

  const fresh = found.filter(
    (r) => !existing.has(
      `${r.from}|${r.via}|${r.to}|${r.toVia || r.via}`.toUpperCase(),
    ),
  );
  if (!fresh.length) return [];

  return saveRelations(
    connection,
    fresh.map((r) => ({
      ...r,
      confidence: 'medium',
      source: 'detected',
      note: 'SQL JOIN ifadesinden otomatik tespit edildi (doğrulanmadı).',
    })),
  );
}
