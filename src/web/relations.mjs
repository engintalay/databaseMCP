/**
 * databaseMCP — ilişki yazma katmanı.
 *
 * İlişkilerin tek kaynağı ~/.config/databaseMCP/schema.yaml'dır. Bu modül:
 *   1. Arayüzden gelen ilişkileri YAML'a YORUM SATIRLARINI KORUYARAK yazar
 *      (dosya baştan dump edilmez; yalnızca ilgili blok metin olarak düzenlenir).
 *   2. SQL'lerdeki JOIN ... ON eşleşmelerini tespit eder. Web arayüzünde
 *      bunlar toplu KAYDEDİLMEZ; kullanıcı her birini düzenleyip tek tek
 *      ekler. MCP (stdio) yolu `source: detected` olarak doğrudan kaydeder.
 *      Bunlar "kesin" sayılmaz; arayüzde tahmin olarak görünür ve hiçbir
 *      işlem onlara dayanmaz.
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
  resolveSchemaForConnection,
  invalidateSchemaYaml,
  clearSchemaCache,
  isBackupTable,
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

/**
 * İlişkinin kolon çiftlerini normalize eder.
 * Yeni biçim `pairs: [{from, to}, ...]`; eski biçim `via`/`toVia` tek çift.
 * @param {object} rel
 * @returns {Array<{from:string,to:string}>}
 */
function relPairs(rel) {
  if (Array.isArray(rel?.pairs) && rel.pairs.length) {
    return rel.pairs
      .map((p) => ({
        from: String(p?.from || '').trim(),
        to: String(p?.to || p?.from || '').trim(),
      }))
      .filter((p) => p.from);
  }
  if (rel?.via) return [{ from: String(rel.via), to: String(rel.toVia || rel.via) }];
  return [];
}

/** Kolon çiftlerini tekilleştirme anahtarına çevirir. */
function pairsKey(pairs) {
  return pairs.map((p) => `${p.from}>${p.to}`.toUpperCase()).join('&');
}

/** Tek satırlık ilişki öğesi üretir. */
function relationLine(rel, indent) {
  const pairs = relPairs(rel);
  const parts = [];
  if (pairs.length > 1) {
    // Çoklu kolon: hedef tablo + kolon çiftleri listesi.
    parts.push(`to: ${yamlScalar(rel.to)}`);
    const inner = pairs
      .map((p) => `{from: ${yamlScalar(p.from)}, to: ${yamlScalar(p.to)}}`)
      .join(', ');
    parts.push(`pairs: [${inner}]`);
  } else {
    const p = pairs[0] || { from: rel.via, to: rel.toVia || rel.via };
    parts.push(`via: ${yamlScalar(p.from)}`);
    parts.push(`to: ${yamlScalar(rel.to)}`);
    // Hedef kolon kaynakla aynı değilse ayrıca yazılır.
    if (p.to && String(p.to).toUpperCase() !== String(p.from).toUpperCase()) {
      parts.push(`toVia: ${yamlScalar(p.to)}`);
    }
  }
  parts.push(`confidence: ${rel.confidence}`, `source: ${rel.source}`);
  if (rel.note) parts.push(`note: ${JSON.stringify(rel.note)}`);
  return `${' '.repeat(indent)}- {${parts.join(', ')}}`;
}

/** `pairs: [{from: X, to: Y}, ...]` metnini çözer. */
function parsePairs(text) {
  const m = /\bpairs:\s*\[([^\]]*)\]/i.exec(text);
  if (!m) return null;
  const out = [];
  const re = /\{\s*from:\s*["']?([^"',}\s]+)["']?\s*,\s*to:\s*["']?([^"',}\s]+)["']?\s*\}/gi;
  let x;
  while ((x = re.exec(m[1]))) out.push({ from: x[1], to: x[2] });
  return out.length ? out : null;
}

/** Bir ilişki öğesinin metninden via/to/toVia/pairs çıkarır. */
function parseItem(text) {
  const pairs = parsePairs(text);
  const via = /\bvia:\s*["']?([^"',}\s]+)/i.exec(text);
  const to = /\bto:\s*["']?([^"',}\s]+)/i.exec(text);
  const toVia = /\btoVia:\s*["']?([^"',}\s]+)/i.exec(text);
  const source = /\bsource:\s*["']?([^"',}\s]+)/i.exec(text);
  const confidence = /\bconfidence:\s*["']?([^"',}\s]+)/i.exec(text);
  return {
    via: via ? via[1] : null,
    to: to ? to[1] : null,
    toVia: toVia ? toVia[1] : null,
    pairs,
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
  const itemIndent = 6;

  const tablesBlock = findBlock(lines, 0, lines.length, 0, 'tables');
  if (!tablesBlock) {
    const block = [
      'tables:',
      `  ${rel.from}:`,
      '    relationships:',
      relationLine(rel, itemIndent),
    ];
    const at = insertPoint(lines, 0, lines.length);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  const tableBlock = findBlock(lines, tablesBlock.start, tablesBlock.end, 2, rel.from);
  if (!tableBlock) {
    const block = [
      `  ${rel.from}:`,
      '    relationships:',
      relationLine(rel, itemIndent),
    ];
    const at = insertPoint(lines, tablesBlock.start, tablesBlock.end);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  // `relationships: []` satırını blok biçimine çevir (findBlock inline boş
  // listeyi blok olarak görmez).
  const inlineEmptyRe = /^ {4}relationships:\s*\[\s*\]\s*(?:#.*)?$/;
  for (let i = tableBlock.start; i < tableBlock.end; i++) {
    if (inlineEmptyRe.test(lines[i])) {
      lines[i] = '    relationships:';
      break;
    }
  }

  const relBlock = findBlock(lines, tableBlock.start, tableBlock.end, 4, 'relationships');
  if (!relBlock) {
    const block = ['    relationships:', relationLine(rel, itemIndent)];
    const at = insertPoint(lines, tableBlock.start, tableBlock.end);
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }

  const items = listItems(lines, relBlock);
  const incomingPairs = relPairs(rel);
  const same = items.find((it) => {
    const p = parseItem(it.text);
    if (!p.to) return false;
    const pPairs = p.pairs || (p.via ? [{ from: p.via, to: p.toVia || p.via }] : []);
    if (!pPairs.length) return false;
    return p.to.toUpperCase() === String(rel.to).toUpperCase()
      && pairsKey(pPairs) === pairsKey(incomingPairs);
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
  const to = String(input?.to || '').trim();
  if (!from) throw new Error('Kaynak tablo (from) gerekli.');
  if (!to) throw new Error('Hedef tablo (to) gerekli.');
  if (from.toUpperCase() === to.toUpperCase()) {
    throw new Error('Kaynak ve hedef tablo aynı olamaz.');
  }

  // Kolon çiftleri: yeni `pairs` dizisi ya da eski `via`/`toVia`.
  let pairs;
  if (Array.isArray(input?.pairs) && input.pairs.length) {
    pairs = input.pairs
      .map((p) => ({
        from: String(p?.from || '').trim(),
        to: String(p?.to || p?.from || '').trim(),
      }))
      .filter((p) => p.from);
  } else {
    const via = String(input?.via || '').trim();
    if (!via) throw new Error('Kaynak kolon (via) gerekli.');
    pairs = [{ from: via, to: String(input?.toVia || '').trim() || via }];
  }
  if (!pairs.length) throw new Error('En az bir kolon çifti gerekli.');
  for (const p of pairs) if (!p.to) p.to = p.from;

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
    to,
    pairs,
    // Geriye dönük alanlar (ilk çift).
    via: pairs[0].from,
    toVia: pairs[0].to,
    confidence,
    source,
    note: input?.note ? String(input.note).trim() : null,
  };
}

/**
 * Bağlantı için şema dosyasını çözer.
 * @param {string} connectionName
 */
function resolveEnv(connectionName, database = null) {
  const { connections } = loadConfig();
  const raw = connections[connectionName];
  if (!raw) throw new Error(`Bağlantı bulunamadı: ${connectionName}`);
  const conn = resolveConnection(raw);
  const schema = resolveSchemaForConnection(connectionName, database);
  if (!schema || schema === 'unbound') {
    throw new Error(`Bağlantı bir şemaya bağlı değil (unbound): ${connectionName}`);
  }
  return { schema, env: conn.environment || null, conn };
}

/** Tablo yedek/stale mi? (ilişki kaydı için) */
function isInactiveTable(name, def) {
  if (!def) return false;
  if (isBackupTable(name, def)) return true;
  return String(def.status || '').toLowerCase() === 'stale';
}

/**
 * İlişkileri şema dosyasına yazar (tek okuma/tek yazma).
 * @param {string} connectionName
 * @param {Array<object>} relations
 * @returns {Array<object>} yazılan ilişkiler
 */
export function saveRelations(connectionName, relations, database = null) {
  const { schema, env, conn } = resolveEnv(connectionName, database);
  const filePath = schemaYamlPath(schema);
  const doc = loadSchemaYaml(schema);
  const tables = doc?.tables || {};
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    text = `version: 1\nschema: ${schema}\ntables:\n`;
  }

  const saved = [];
  const isExternal = (name) => String(name || '').includes('.');
  for (const input of relations) {
    let rel = normalizeRelation(input);
    // Çapraz VT referansında yerel tablo `from` olmalı; gerekirse yönü çevir.
    if (isExternal(rel.from) && !isExternal(rel.to)) {
      const pairs = rel.pairs.map((p) => ({ from: p.to, to: p.from }));
      rel = { ...rel, from: rel.to, to: rel.from, pairs, via: pairs[0].from, toVia: pairs[0].to };
    }
    if (isExternal(rel.from)) {
      throw new Error(`Kaynak tablo yerel şemada olmalı (${schema}): ${rel.from}`);
    }
    if (!tables[rel.from]) {
      throw new Error(`Tablo şemada tanımlı değil (${schema}): ${rel.from} -> ${rel.to}`);
    }
    if (!isExternal(rel.to) && !tables[rel.to]) {
      throw new Error(`Tablo şemada tanımlı değil (${schema}): ${rel.from} -> ${rel.to}`);
    }
    if (isInactiveTable(rel.from, tables[rel.from])
      || (!isExternal(rel.to) && isInactiveTable(rel.to, tables[rel.to]))) {
      throw new Error(`Yedek/arşiv veya stale tablo ilişkisi kaydedilmez: ${rel.from} -> ${rel.to}`);
    }
    text = applyRelationToYaml(text, { ...rel, schema, connection: connectionName });
    saved.push({ ...rel, schema, env });
  }

  writeFileAtomic(filePath, text);
  invalidateSchemaYaml(schema);
  clearSchemaCache(connectionName, database);
  return saved;
}

/**
 * Tek ilişki ekler/günceller.
 * @param {object} input { connection, from, via, to, confidence, source, note }
 */
export function addRelation(input) {
  const connection = String(input?.connection || '').trim();
  if (!connection) throw new Error('connection gerekli.');
  const [saved] = saveRelations(connection, [input], input?.database || null);
  return saved;
}

/** Tablo bloğunu yeniden bulur (satır kaymasına karşı). */
function locateTableBlock(lines, table) {
  const tablesBlock = findBlock(lines, 0, lines.length, 0, 'tables');
  if (!tablesBlock) return null;
  return findBlock(lines, tablesBlock.start, tablesBlock.end, 2, table);
}

/** Tablo için relationships bloğunu yeniden bulur. */
function locateRelationBlock(lines, table) {
  const tableBlock = locateTableBlock(lines, table);
  if (!tableBlock) return null;
  return findBlock(lines, tableBlock.start, tableBlock.end, 4, 'relationships');
}

/**
 * YAML metninden eşleşen ilişki öğesini siler (yorumları korur).
 * @param {string} text
 * @param {object} rel normalize edilmiş ilişki (+ env)
 * @returns {string}
 */
function removeRelationFromYaml(text, rel) {
  const lines = text.split('\n');

  const tablesBlock = findBlock(lines, 0, lines.length, 0, 'tables');
  if (!tablesBlock) return text;
  const tableBlock = findBlock(lines, tablesBlock.start, tablesBlock.end, 2, rel.from);
  if (!tableBlock) return text;
  const relBlock = findBlock(lines, tableBlock.start, tableBlock.end, 4, 'relationships');
  if (!relBlock) return text;

  const items = listItems(lines, relBlock);
  const target = items.find((it) => {
    const p = parseItem(it.text);
    if (!p.to) return false;
    const pPairs = p.pairs || (p.via ? [{ from: p.via, to: p.toVia || p.via }] : []);
    if (!pPairs.length) return false;
    return p.to.toUpperCase() === String(rel.to).toUpperCase()
      && pairsKey(pPairs) === pairsKey(relPairs(rel));
  });
  if (!target) return text;
  lines.splice(target.start, target.end - target.start);

  // İlişki kalmadıysa boş `relationships:` (ve boş tablo bloğu) kalmasın.
  // Satır kaydığından blokları baştan bulmak gerekir.
  const remainingBlock = locateRelationBlock(lines, rel.from);
  if (remainingBlock) {
    const remaining = listItems(lines, remainingBlock).filter((it) => it.text.trim());
    if (!remaining.length) {
      const tableBlock = locateTableBlock(lines, rel.from);
      const tableHasOtherContent = tableBlock
        ? lines.slice(tableBlock.start, remainingBlock.keyLine).some((l) => l.trim())
        : false;
      lines.splice(remainingBlock.keyLine, 1);
      if (!tableHasOtherContent && tableBlock) {
        const table = locateTableBlock(lines, rel.from);
        if (table) lines.splice(table.keyLine, 1);
      }
    }
  }
  return lines.join('\n');
}

/** Şema dosyasını okur (yoksa iskelet). */
function readSchemaText(schema) {
  try {
    return fs.readFileSync(schemaYamlPath(schema), 'utf8');
  } catch {
    return `version: 1\nschema: ${schema}\ntables:\n`;
  }
}

/**
 * Bir ilişkiyi schema.yaml'dan siler.
 * @param {object} input { connection, from, to, pairs|via|toVia }
 * @returns {{ok:boolean, removed:boolean}}
 */
export function deleteRelation(input) {
  const connection = String(input?.connection || '').trim();
  if (!connection) throw new Error('connection gerekli.');
  const database = input?.database || null;
  const { schema, env } = resolveEnv(connection, database);
  const rel = normalizeRelation(input);
  const filePath = schemaYamlPath(schema);
  const before = readSchemaText(schema);
  const after = removeRelationFromYaml(before, { ...rel, env });
  const removed = after !== before;
  if (removed) {
    writeFileAtomic(filePath, after);
    invalidateSchemaYaml(schema);
    clearSchemaCache(connection, database);
  }
  return { ok: true, removed };
}

/**
 * Var olan bir ilişkiyi günceller (eski kaydı silip yenisini yazar).
 * @param {object} input { connection, original:{from,to,pairs|via|toVia}, relation:{...} }
 * @returns {object} yazılan ilişki
 */
export function updateRelation(input) {
  const connection = String(input?.connection || '').trim();
  if (!connection) throw new Error('connection gerekli.');
  if (!input?.original) throw new Error('original (eski ilişki) gerekli.');
  if (!input?.relation) throw new Error('relation (yeni ilişki) gerekli.');
  const database = input?.database || null;
  const { schema, env } = resolveEnv(connection, database);
  const original = normalizeRelation(input.original);
  const next = normalizeRelation({ ...input.relation, from: input.relation.from || original.from });

  const filePath = schemaYamlPath(schema);
  let text = readSchemaText(schema);
  text = removeRelationFromYaml(text, { ...original, env });
  text = applyRelationToYaml(text, { ...next, schema, connection });
  writeFileAtomic(filePath, text);
  invalidateSchemaYaml(schema);
  clearSchemaCache(connection, database);
  return { ...next, schema, env };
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
 * FROM bölümündeki tabloları ve takma adlarını çıkarır.
 * Hem `FROM A a JOIN B b ON ...` hem `FROM A a, B b, C c WHERE ...` biçimini destekler.
 * @param {string} sql yorumları/string'leri temizlenmiş SQL
 * @returns {Map<string,string>} takma ad / tablo adı -> tablo adı
 */
function parseFromTables(sql) {
  const aliases = new Map();
  const m = /\bfrom\b([\s\S]*?)(?=\b(?:where|group|order|having|union|intersect|minus|for|limit|offset)\b|$)/i.exec(sql);
  if (!m) return aliases;

  let clause = m[1];
  // JOIN modifier'larıyla birlikte virgüle çevir; ON koşullarını at.
  clause = clause.replace(/\b(?:inner|left|right|full|outer|cross)?\s*(?:outer\s+)?join\b/gi, ',');
  clause = clause.replace(/\bon\b[^,()]*/gi, '');

  for (const part of clause.split(',')) {
    // Nitelikli ad: `TABLO`, `Sahip.TABLO`, `VT.Sahip.TABLO` ve Sybase biçimi
    // `VT..TABLO` (boş sahip) desteklenir; köşeli parantezli adlar da olur.
    const r = /^\s*((?:\[[^\]]+\]|[A-Za-z_][\w$#]*)(?:\.(?:\[[^\]]+\]|[A-Za-z_][\w$#]*)?)*)(?:\s+(?:as\s+)?(\[[^\]]+\]|[A-Za-z_][\w$#]*))?/i.exec(part);
    if (!r) continue;
    const cleanSeg = (s) => String(s).replace(/^\[|\]$/g, '');
    const rawName = r[1];
    const segments = rawName.split('.').filter((s) => s.length > 0);
    // Çapraz VT referansı (`VT..TABLO` veya `VT.Sahip.TABLO`) korunur;
    // aynı VT içindeki `Sahip.TABLO` yalnızca tablo adına indirgenir.
    const isCrossDb = rawName.includes('..') || segments.length >= 3;
    const table = isCrossDb
      ? rawName.split('.').map(cleanSeg).join('.')
      : cleanSeg(segments[segments.length - 1] || rawName);
    let alias = r[2] ? cleanSeg(r[2]) : null;
    if (alias && SQL_KEYWORDS.has(alias.toLowerCase())) alias = null;
    aliases.set((alias || table).toUpperCase(), table);
    aliases.set(table.toUpperCase(), table);
  }
  return aliases;
}

/**
 * SQL içindeki tablo eşleşmelerinden ilişki çıkarır.
 * `alias.kolon = alias.kolon` biçimindeki eşitlikler (JOIN ... ON veya WHERE)
 * kullanılır. Aynı iki tablo arasındaki birden çok eşitlik tek ilişkide
 * `pairs` olarak toplanır.
 * @param {string} sql
 * @returns {Array<{from:string, to:string, pairs:Array<{from:string,to:string}>}>}
 */
export function parseJoinRelations(sql) {
  // Sybase/SSMS betikleri birden çok sorguyu `GO` satırıyla ayırır.
  const batches = String(sql || '').split(/^\s*GO\s*;?\s*$/im);
  const groups = new Map();
  const eqRe = /\b([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)\s*=\s*([A-Za-z_][\w$#]*)\.([A-Za-z_][\w$#]*)\b/g;

  for (const batch of batches) {
    const s = stripSql(batch);
    if (!s.trim()) continue;
    const aliases = parseFromTables(s);
    eqRe.lastIndex = 0;
    let m;
    while ((m = eqRe.exec(s))) {
      const t1 = aliases.get(m[1].toUpperCase());
      const t2 = aliases.get(m[3].toUpperCase());
      if (!t1 || !t2) continue;
      if (t1.toUpperCase() === t2.toUpperCase()) continue;
      if (/^sys/i.test(t1) || /^sys/i.test(t2)) continue;

      // Tablo çifti sırasından bağımsız grupla; yön ilk karşılaşmadan alınır.
      const key = [t1.toUpperCase(), t2.toUpperCase()].sort().join('|');
      let g = groups.get(key);
      if (!g) {
        g = { from: t1, to: t2, pairs: [] };
        groups.set(key, g);
      }
      const reversed = g.from.toUpperCase() !== t1.toUpperCase();
      const cf = reversed ? m[4] : m[2];
      const ct = reversed ? m[2] : m[4];
      const pk = `${cf}>${ct}`.toUpperCase();
      if (!g.pairs.some((p) => `${p.from}>${p.to}`.toUpperCase() === pk)) {
        g.pairs.push({ from: cf, to: ct });
      }
    }
  }
  return [...groups.values()];
}

/**
 * SQL'de tespit edilip schema.yaml'da henüz OLMAYAN ilişkileri döndürür.
 * Web arayüzü bunları kaydetmez; kullanıcı her birini düzenleyip tek tek
 * ekler (`/api/relations`). MCP (stdio) yolu `recordDetectedRelations` ile
 * doğrudan kaydeder.
 * @param {{connection:string, sql:string}} input
 * @returns {Array<{from:string,to:string,pairs:Array<{from:string,to:string}>}>}
 */
export function findNewDetectedRelations({ connection, sql, database = null }) {
  if (!connection || !sql) return [];
  const found = parseJoinRelations(sql);
  if (!found.length) return [];

  const { connections } = loadConfig();
  const raw = connections[connection];
  if (!raw) return [];
  const conn = resolveConnection(raw);
  const { db } = yamlForConnection(connection, conn, database);
  const tables = db?.tables || {};

  const existing = new Set();
  for (const [table, def] of Object.entries(tables)) {
    for (const rel of def?.relationships || []) {
      if (!rel?.to) continue;
      existing.add(
        `${table}|${rel.to}|${pairsKey(relPairs(rel))}`.toUpperCase(),
      );
    }
  }

  // Çapraz VT referansı (`VT..TABLO`) yerel şemada aranmaz; dış tablo sayılır.
  const isExternal = (name) => String(name || '').includes('.');
  const isActiveLocal = (name) => {
    const def = tables[name];
    return Boolean(def) && !isInactiveTable(name, def);
  };

  return found
    .map((r) => {
      // Yerel tablo `from` olacak şekilde yönlendir (dış tablo `to`).
      if (isExternal(r.from) && !isExternal(r.to)) {
        return {
          from: r.to,
          to: r.from,
          pairs: r.pairs.map((p) => ({ from: p.to, to: p.from })),
        };
      }
      return r;
    })
    .filter((r) => {
      if (isExternal(r.from)) return false; // yerel tablo yok
      if (!isActiveLocal(r.from)) return false;
      if (!isExternal(r.to) && !isActiveLocal(r.to)) return false;
      return !existing.has(
        `${r.from}|${r.to}|${pairsKey(relPairs(r))}`.toUpperCase(),
      );
    });
}

/**
 * Çalıştırılan SQL'de tespit edilen ilişkileri schema.yaml'a ekler (MCP yolu).
 * Var olan kayıtlar (özellikle doğrulanmışlar) korunur; yalnızca yeni
 * eşleşmeler `source: detected`, `confidence: medium` olarak yazılır.
 * @param {{connection:string, sql:string}} input
 * @returns {Array<object>} eklenen ilişkiler
 */
export function recordDetectedRelations({ connection, sql, database = null }) {
  const fresh = findNewDetectedRelations({ connection, sql, database });
  if (!fresh.length) return [];

  return saveRelations(
    connection,
    fresh.map((r) => ({
      ...r,
      confidence: 'medium',
      source: 'detected',
      note: 'SQL JOIN ifadesinden otomatik tespit edildi (doğrulanmadı).',
    })),
    database,
  );
}
