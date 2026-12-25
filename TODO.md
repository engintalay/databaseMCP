# TODO — Şema Dosyalarının Ayrılması

Plan: `schema-ayirma-plani.md` (proje kökü)

## Faz 0 — Hazırlık ve kararlar (kod yok)
- [x] `_base.yaml` içeriği ve `extends` semantiği (taban + çocuk `tables` birleşimi, çocuk kazanır; `relationships` birleşimi)
- [x] `status: stale` davranışı (canlıda olmayan tablo; `getSchema`'da varsayılan gizle / `includeStale`?)
- [x] `unbound` bağlantı davranışı (`EBelge_Test`, `DWH` → `unbound`; `getSchema`/`sqlgen`/`relations` ne döner)
- [x] `_NOT` meta anahtarının tablo sayılmaması
- [x] `schema.yaml` geriye uyum (dosya yoksa eski tek dosyaya düşülsün mü)
- [x] `config.json` `schema` alanı (yeni bağlantılarda yazılacak mı, mevcutlara dokunulacak mı)

## Faz 1 — `src/web/schema.mjs` çekirdek
- [x] `schemaYamlPath(schemaName)` → `schemas/<schema>.yaml`
- [x] `loadSchemaYaml(schemaName)` → dosya başına önbellek (`Map`); `extends` varsa taban dosyayla birleştir
- [x] `invalidateSchemaYaml(schemaName)` → ilgili dosya + tabanının önbelleğini temizle
- [x] `resolveSchemaForConnection(connectionName)` → `schema-bindings.yaml` → `config.json` `schema` → `dbname` türetme → `unbound`
- [x] `yamlForConnection()` → bağlantının şemasını çöz, şema dosyasının kök bölümlerini döndür
- [x] `isBackupTable(name, def)` → `status: backup|archive` veya tarih ekli ad (`_YYYYMMDD`, `_YYYYMM`, `_YYYY`); elle `status: active` öncelikli
- [x] `loadCrossJoins()` / `canCrossJoin(fromSchema, toSchema)` → `schema-cross-joins.yaml` yönlü izin kontrolü
- [x] `syncBindings()` → `config.json` bağlantılarıyla `schema-bindings.yaml`'ı güncelle
- [x] `syncSchema(connectionName)` → canlı metadata'yı YAML'a yaz, elle girilen alanları koru (`description`, `note`, `verified` ilişkiler, `business_keys`); canlıda olmayan tablolar `status: stale`
- [x] `getSchema()` → yedek tabloları varsayılan filtrele; `includeBackups` ile dahil et; `offline` seçeneğiyle canlı metadata sorgusu yapma
- [x] `clearSchemaCache` → tüm şema önbelleklerini temizle

## Faz 2 — `src/web/relations.mjs`
- [x] `resolveEnv` → şema dosyası çözümü
- [x] YAML yazma/silme yollarını `databases.<env>.tables` → kök `tables`'a indir (girinti 0/2/4/6)
- [x] `saveRelations`, `addRelation`, `deleteRelation`, `updateRelation`, `recordDetectedRelations`, `findNewDetectedRelations` → bağlantıdan şema dosyasını çöz
- [x] Tespit edilen ilişkiler yalnızca aynı şema içindeki aktif tablolar için kaydedilsin; yedek tablolar ve izin tablosunda olmayan çapraz şema ilişkileri kaydedilmesin

## Faz 3 — `src/web/sqlgen.mjs` + `src/web/server.mjs` sqlgen uçları
- [x] `generateSql` / `buildCustomSql`: yalnızca bağlantının şemasındaki aktif tabloları ve ilişkileri kullan; canlı bağlantı gerektirme
- [x] `/api/sqlgen` ve `/api/sqlgen/custom`: `getSchema` + `fetchTableMeta` (`getTableDetail`) bağımlılığını kaldır/opsiyonel yap; `columnsByTable` YAML kolonlarından üret
- [x] Yedek tabloları ve izin tablosunda olmayan çapraz şema join'lerini önerme

## Faz 4 — `src/server.js` + `src/mcp/stdio.mjs`
- [x] `loadSchema()` tüm `schemas/*.yaml` dosyalarını yüklesin
- [x] `describe_schema` aracı `schema` parametresi alsın (geriye dönük uyum için `environment` de kabul edilebilir)
- [x] `schemaText` / `schemaTables` uyarlaması
- [x] Yedek tabloları varsayılan olarak listelemesin
- [x] `stdio.mjs`: `recordDetectedRelations` bağlantı adıyla çağrılıyor; yol çözümü değişecek (kod değişikliği gerekmez, doğrula)

## Faz 5 — Zamanlayıcı (`src/web/server.mjs`)
- [x] 24 saatte bir `syncSchema` + `syncBindings`; `DATABASEMCP_SCHEMA_SYNC_MS` ile kapatılabilir/ayarlanabilir (0/negatif = kapalı)
- [x] `server.listen` sonrası kurulum; kapanışta `clearInterval`

## Faz 6 — Geçiş
- [x] Mevcut `schema.yaml` `test` + `prod` `tables` bölümlerini `evdb.yaml`'a birleştir (`verified` öncelikli; `ARC_*` tablolarında `test`'teki `ARSIVOID`/`primary_key` ve zengin ilişkiler korunmalı)
- [x] `ARC_*` tablolarını `arc_evdo.yaml`'a ayır
- [x] Tarih ekli tabloları `status: backup` işaretle
- [x] `schema-bindings.yaml` mevcut bağlantılardan üret
- [x] `schema-cross-joins.yaml` başlangıç kurallarıyla oluştur
- [x] `evdo_data.yaml` / `ehaciz.yaml` iskeletleri
- [x] Eski `schema.yaml`'ı `.bak` yap

## Faz 7 — Doğrulama ve kapanış
- [x] Test/derleme çalıştır
- [x] `detect_changes` (GitNexus) çalıştır
- [x] `TODO.md` işaretle
- [x] Commit
