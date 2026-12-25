#!/usr/bin/env node
/**
 * Tek global schema.yaml'ı şema başına ayrı dosyalara böler.
 *
 * - schemas/_base.yaml        : ortak tanımlar (common_primary_key, business_keys)
 * - schemas/evdb.yaml         : ARC_* dışı tablolar (test + prod birleşik)
 * - schemas/arc_evdo.yaml     : ARC_* tabloları
 * - schemas/evdo_data.yaml    : iskelet
 * - schemas/ehaciz.yaml       : iskelet
 * - schema-bindings.yaml      : config.json bağlantılarından
 * - schema-cross-joins.yaml   : başlangıç kuralları
 * - schema.yaml               : schema.yaml.bak olarak yedeklenir ve kaldırılır
 *
 * Idempotent: schema.yaml yoksa schema.yaml.bak kaynağından yeniden üretir;
 * mevcut .bak dosyasının üzerine yazmaz.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

function configDir() {
  const base = process.env.XDG_CONFIG_HOME
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  return path.join(base, 'databaseMCP');
}

const DIR = configDir();
const SCHEMAS_DIR = path.join(DIR, 'schemas');
const SRC = path.join(DIR, 'schema.yaml');
const BAK = path.join(DIR, 'schema.yaml.bak');

function isMetaKey(k) {
  return String(k || '').startsWith('_');
}

function isDateSuffixed(name) {
  return /_\d{4}(\d{2})?(\d{2})?$/.test(String(name || ''));
}

function relPairs(r) {
  if (Array.isArray(r?.pairs) && r.pairs.length) {
    return r.pairs.map((p) => `${p?.from || ''}>${p?.to || ''}`).join(',');
  }
  return `${r?.via || ''}>${r?.toVia || r?.via || ''}`;
}

function relKey(r) {
  return `${String(r?.to || '').toUpperCase()}|${relPairs(r)}`;
}

/** İki ilişki listesini birleştirir; verified öncelikli, çift kayıt tekilleşir. */
function mergeRelationships(testRels, prodRels) {
  const out = [];
  const index = new Map();
  const add = (r) => {
    if (!r || !r.to) return;
    const k = relKey(r);
    if (!index.has(k)) {
      index.set(k, out.length);
      out.push(r);
      return;
    }
    const i = index.get(k);
    const cur = out[i];
    const curVerified = cur.source === 'verified';
    const newVerified = r.source === 'verified';
    if (newVerified && !curVerified) out[i] = r;
  };
  for (const r of testRels || []) add(r);
  for (const r of prodRels || []) add(r);
  return out;
}

/** test + prod tablo tanımlarını birleştirir (test öncelikli, verified ilişki öncelikli). */
function mergeTable(testDef, prodDef) {
  if (!testDef) return { ...prodDef };
  if (!prodDef) return { ...testDef };
  const columns = { ...(prodDef.columns || {}), ...(testDef.columns || {}) };
  const out = {
    ...prodDef,
    ...testDef,
    columns,
    relationships: mergeRelationships(testDef.relationships, prodDef.relationships),
  };
  if (testDef.primary_key) out.primary_key = testDef.primary_key;
  else if (prodDef.primary_key) out.primary_key = prodDef.primary_key;
  if (!out.description && prodDef.description) out.description = prodDef.description;
  return out;
}

function writeYaml(file, data) {
  const text = yaml.dump(data, { noRefs: true, lineWidth: -1, sortKeys: false });
  fs.writeFileSync(file, text, 'utf8');
}

function deriveSchema(dbname) {
  const db = String(dbname || '').trim().toUpperCase();
  if (db === 'EVDB' || db === 'EVDO' || db === 'RAPOR') return 'evdb';
  if (/^EVDO_\d+$/.test(db)) return 'evdo_data';
  if (/^ARC_EVDO_\d+$/.test(db)) return 'arc_evdo';
  if (db === 'EHACIZ') return 'ehaciz';
  return 'unbound';
}

function main() {
  let source = SRC;
  if (!fs.existsSync(source)) {
    if (!fs.existsSync(BAK)) {
      console.error(`Kaynak bulunamadı: ${SRC} (ve ${BAK} yok)`);
      process.exit(1);
    }
    source = BAK;
  }
  const doc = yaml.load(fs.readFileSync(source, 'utf8')) || {};
  const testTables = doc?.databases?.test?.tables || {};
  const prodTables = doc?.databases?.prod?.tables || {};

  const allNames = new Set([
    ...Object.keys(testTables),
    ...Object.keys(prodTables),
  ]);
  const merged = {};
  for (const name of allNames) {
    if (isMetaKey(name)) continue;
    const def = mergeTable(testTables[name], prodTables[name]);
    if (isDateSuffixed(name) && String(def.status || '').toLowerCase() !== 'active') {
      def.status = 'backup';
    }
    merged[name] = def;
  }

  const evdbTables = {};
  const arcTables = {};
  for (const [name, def] of Object.entries(merged)) {
    if (name.startsWith('ARC_')) arcTables[name] = def;
    else evdbTables[name] = def;
  }

  fs.mkdirSync(SCHEMAS_DIR, { recursive: true });
  const now = new Date().toISOString();

  const base = {
    version: 1,
    schema: '_base',
    description: doc.description || '',
    updated_at: now,
    common_primary_key: doc.common_primary_key || [],
    business_keys: doc.business_keys || {},
    tables: {},
  };
  if (prodTables._NOT) base._NOT = prodTables._NOT;
  writeYaml(path.join(SCHEMAS_DIR, '_base.yaml'), base);

  writeYaml(path.join(SCHEMAS_DIR, 'evdb.yaml'), {
    version: 1,
    schema: 'evdb',
    description: 'EVDB + EVDO + RAPOR (test + prod birleşik; ARC_* dışı tablolar).',
    updated_at: now,
    extends: '_base',
    source: 'migration',
    tables: evdbTables,
  });

  writeYaml(path.join(SCHEMAS_DIR, 'arc_evdo.yaml'), {
    version: 1,
    schema: 'arc_evdo',
    description: 'ARC_EVDO_21 … ARC_EVDO_62 arşiv şeması (ARC_* tabloları).',
    updated_at: now,
    extends: '_base',
    source: 'migration',
    tables: arcTables,
  });

  writeYaml(path.join(SCHEMAS_DIR, 'evdo_data.yaml'), {
    version: 1,
    schema: 'evdo_data',
    description: 'EVDO_1 … EVDO_62 yatay bölünmüş veri şeması (iskelet).',
    updated_at: now,
    extends: '_base',
    source: 'migration',
    tables: {},
  });

  writeYaml(path.join(SCHEMAS_DIR, 'ehaciz.yaml'), {
    version: 1,
    schema: 'ehaciz',
    description: 'EHaciz şeması (test/prod/pilot aynı; iskelet).',
    updated_at: now,
    extends: '_base',
    source: 'migration',
    tables: {},
  });

  // schema-bindings.yaml — config.json bağlantılarından
  const bindings = {};
  const cfgPath = path.join(DIR, 'config.json');
  if (fs.existsSync(cfgPath)) {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const group of Object.values(cfg || {})) {
      const conns = group?.connections || {};
      for (const [name, c] of Object.entries(conns)) {
        const dbname = c.dbname || c.database || null;
        const schema = c.schema || deriveSchema(dbname);
        bindings[name] = {
          schema,
          dbname,
          environment: c.environment || null,
        };
      }
    }
  }
  writeYaml(path.join(DIR, 'schema-bindings.yaml'), {
    version: 1,
    updated_at: now,
    bindings,
  });

  // schema-cross-joins.yaml — başlangıç kuralları
  writeYaml(path.join(DIR, 'schema-cross-joins.yaml'), {
    version: 1,
    updated_at: now,
    rules: {
      evdo_data: ['evdb', 'ehaciz'],
      arc_evdo: ['evdb', 'ehaciz'],
      evdb: ['ehaciz'],
    },
  });

  // Eski schema.yaml'ı yedekle ve kaldır (mevcut .bak'ın üzerine yazma).
  if (fs.existsSync(SRC)) {
    if (!fs.existsSync(BAK)) fs.copyFileSync(SRC, BAK);
    fs.unlinkSync(SRC);
  }

  console.log(`Geçiş tamamlandı: evdb=${Object.keys(evdbTables).length}, arc_evdo=${Object.keys(arcTables).length}, bindings=${Object.keys(bindings).length}`);
}

main();
