# databaseMCP — Şema Dosyalarının Ayrılması Planı

## Amaç

Tek global `~/.config/databaseMCP/schema.yaml` dosyasını mantıksal şema başına ayrı YAML dosyalarına bölmek; şema dosyaları paylaşılabilir olsun, bağlantı/ortam bilgisi içermesin.

## Şema ayrımı

```
~/.config/databaseMCP/
  config.json                 # bağlantılar (kullanıcıya özel)
  schema-bindings.yaml        # bağlantı → şema eşlemesi (yerel, otomatik güncellenir)
  schema-cross-joins.yaml     # yönlü çapraz join izin tablosu
  schemas/
    _base.yaml                # ortak tanımlar (common_primary_key, business_keys, ortak notlar)
    evdb.yaml                 # EVDB + EVDO + RAPOR (test + prod aynı; asıl tablolar kalıcı)
    evdo_data.yaml            # EVDO_1 … EVDO_62 (yatay bölünme, aynı şema)
    arc_evdo.yaml             # ARC_EVDO_21 … ARC_EVDO_62 (aynı şema)
    ehaciz.yaml               # EHaciz (test/prod/pilot aynı)
```

- `EVDB` (test + prod), `EVDO`, `RAPOR` → `evdb.yaml`
- `EVDO_1` … `EVDO_62` → `evdo_data.yaml`
- `ARC_EVDO_21` … `ARC_EVDO_62` → `arc_evdo.yaml`
- `EHaciz` → `ehaciz.yaml`
- `gibortak`, `sicil` şemaları sonradan kullanıcı tarafından eklenecek.

## Şema dosyası biçimi

```yaml
version: 1
schema: evdo_data
description: ...
updated_at: 2026-12-25T10:00:00Z
source: live-sync
common_primary_key: [ARSIVOID, OID, ORGOID]
business_keys: {...}
tables:
  ARC_TAKIBAT:
    status: active
    columns: {...}
    relationships: [...]
  ARC_TAKIBAT_20240115:
    status: backup           # sorgularda kullanılmaz
```

- Şema dosyalarında bağlantı/ortam bilgisi ve `cross_schema_joins` bölümü olmaz.
- `status: backup|archive` veya tarih ekli ad (`_YYYYMMDD`, `_YYYYMM`, `_YYYY`) → yedek; elle `status: active` her zaman öncelikli.
- Yedek tablolar varsayılan olarak sorgu/SQL üretimi/ilişki tahmininde kullanılmaz; `includeBackups` ile dahil edilir.

## `schema-bindings.yaml`

```yaml
version: 1
updated_at: 2026-12-25T10:00:00Z
bindings:
  evdb_test:   { schema: evdb,      dbname: EVDB,        environment: test }
  RAPOR:       { schema: evdb,      dbname: EVDB,        environment: prod }
  evdo:        { schema: evdb,      dbname: EVDO,        environment: prod }
  evdo_1:      { schema: evdo_data, dbname: EVDO_1,      environment: prod }
  evdo_62:     { schema: evdo_data, dbname: EVDO_62,     environment: prod }
  arc_evdo_21: { schema: arc_evdo,  dbname: ARC_EVDO_21, environment: prod }
  arc_evdo_62: { schema: arc_evdo,  dbname: ARC_EVDO_62, environment: prod }
  ehaciz_test: { schema: ehaciz,    dbname: EHACIZ,      environment: test }
```

- Bağlantı eklenince eşleme otomatik güncellenir: `config.json` `schema` alanı → `dbname` türetme (`EVDB`/`EVDO`/`RAPOR` → `evdb`, `EVDO_<n>` → `evdo_data`, `ARC_EVDO_<n>` → `arc_evdo`, `EHACIZ` → `ehaciz`) → `unbound`.
- Bağlantı silinince eşleme temizlenir.
- Her kullanıcı kendi eşlemesini taşır; herkes her bağlantıya sahip olmak zorunda değil.

## `schema-cross-joins.yaml`

```yaml
version: 1
updated_at: 2026-12-25T10:00:00Z
rules:
  evdo_data:
    - evdb
    - ehaciz
  arc_evdo:
    - evdb
    - ehaciz
  evdb:
    - ehaciz
```

- Yönlüdür: `evdo_data → ehaciz` var; `ehaciz → evdo_data` yoksa ters yön yasaktır.
- Kural yoksa o şema hiçbir şemayla çapraz join yapamaz.
- Her şema ayrı makinedeymiş gibi davranır; farklı VT'lere join varsayılan olarak yasak.

## Kod değişiklikleri

1. `src/web/schema.mjs`
   - `schemaYamlPath(schemaName)` → `schemas/<schema>.yaml`.
   - `loadSchemaYaml(schemaName)` → dosya başına önbellek; `extends` varsa taban dosyayla birleştirir.
   - `resolveSchemaForConnection(connectionName)` → `schema-bindings.yaml` → `config.json` `schema` alanı → `dbname` türetme → `unbound`.
   - `yamlForConnection()` → bağlantının şemasını çözer, şema dosyasının kök bölümlerini döndürür.
   - `invalidateSchemaYaml(schemaName)` → ilgili dosya ve tabanının önbelleğini temizler.
   - `isBackupTable(name, def)` → `status: backup|archive` veya tarih ekli ad → yedek; elle `status: active` öncelikli.
   - `getSchema()` → yedek tabloları varsayılan olarak filtreler; `includeBackups` ile dahil eder; `offline` seçeneğiyle canlı metadata sorgusu yapmaz.
   - `syncSchema(connectionName)` → canlı metadata'yı YAML'a yazar, elle girilen alanları korur.
   - `syncBindings()` → `config.json` bağlantılarıyla `schema-bindings.yaml`'ı günceller.
   - `loadCrossJoins()` / `canCrossJoin(fromSchema, toSchema)` → `schema-cross-joins.yaml`'dan yönlü izin kontrolü.
2. `src/web/relations.mjs`
   - `saveRelations`, `addRelation`, `deleteRelation`, `updateRelation`, `recordDetectedRelations` → bağlantıdan şema dosyasını çözer.
   - YAML yazma/silme fonksiyonlarındaki `databases.<env>.tables` yolu `tables` köküne iner.
   - Tespit edilen ilişkiler yalnızca aynı şema içindeki aktif tablolar için kaydedilir; yedek tablolar ve izin tablosunda olmayan çapraz şema ilişkileri kaydedilmez.
3. `src/web/sqlgen.mjs`
   - Yalnızca bağlantının şemasındaki aktif tabloları ve ilişkileri kullanır; canlı bağlantı gerektirmez.
   - Yedek tabloları ve izin tablosunda olmayan çapraz şema join'lerini önermez.
4. `src/server.js`
   - `loadSchema()` tüm `schemas/*.yaml` dosyalarını yükler.
   - `describe_schema` aracı `schema` parametresi alır (geriye dönük uyum için `environment` de kabul edilebilir); yedek tabloları varsayılan olarak listelemez.
5. `src/mcp/stdio.mjs`
   - `recordDetectedRelations` zaten bağlantı adıyla çağrılıyor; sadece yol çözümü değişir.
6. Zamanlayıcı
   - `src/web/server.mjs` içinde 24 saatte bir `syncSchema` + `syncBindings`; `DATABASEMCP_SCHEMA_SYNC_MS` ile kapatılabilir/ayarlanabilir.
7. Geçiş
   - Mevcut `schema.yaml`'daki `test` ve `prod` bloklarındaki `tables` bölümleri `evdb.yaml`'a taşınır (ikisi aynı şema olduğu için birleştirilir; çakışan kayıtlarda `verified` öncelikli).
   - `ARC_*` tabloları `arc_evdo.yaml`'a ayrılır.
   - Tarih ekli tablolar `status: backup` olarak işaretlenir.
   - `schema-bindings.yaml` mevcut bağlantılardan üretilir.
   - `schema-cross-joins.yaml` başlangıç kurallarıyla oluşturulur.
   - Eski `schema.yaml` yedeklenir (`.bak`).

## Kararlar

- Periyodik güncelleme: 24 saat.
- Yedek tablo tespiti: tarih deseni aday; elle işaretleme her zaman geçerli.
- Çapraz join izni: yönlü, merkezi `schema-cross-joins.yaml`.
- `gibortak` / `sicil` kuralları sonradan kullanıcı tarafından eklenecek.

### Faz 0 kararları

- `_base.yaml`: `common_primary_key`, `business_keys`, ortak `description`/notlar. `extends: _base` → taban `tables` + çocuk `tables` birleşimi (çocuk kazanır); aynı tablonun `relationships` listeleri birleştirilir (çift kayıt tekilleştirilir).
- `status: stale`: canlıda olmayan tablo. `getSchema` varsayılan olarak gizler; `includeStale: true` ile dahil eder. `syncSchema` canlıda olmayan mevcut tabloları `stale` işaretler.
- `unbound`: `getSchema` canlı metadata + boş dokümante şema + `unbound: true` + `warning` döndürür; `offline` modda boş tablo listesi. `sqlgen` uçları 400 hata verir; `relations` yazma işlemleri hata verir.
- `_NOT` ve `_` ile başlayan anahtarlar meta kabul edilir, tablo sayılmaz.
- Eski tek `schema.yaml` geriye uyum için okunmaz; yalnızca `schemas/*.yaml` kullanılır. Geçiş scripti eski dosyayı `.bak` yapar.
- `config.json` `schema` alanı opsiyonel; yeni bağlantılarda yazılabilir, mevcutlara dokunulmaz. Çözüm sırası: `schema-bindings.yaml` → `config.json` `schema` → `dbname` türetme → `unbound`.

## Fazlar

Bağımlılık sırası: 0 → 1 → 2 → 3 → 4 → 5 → 6 → 7. Faz 2–4 hepsi Faz 1 API'sine bağlıdır; tek ajan kuralı gereği sıralı yürütülür.

### Faz 0 — Hazırlık ve kararlar (kod yok)
Bağımlılık: yok. Diğer tüm fazların girdisi.

- `_base.yaml` içeriği: `common_primary_key`, `business_keys`, ortak notlar; `extends` semantiği (taban `tables` + çocuk `tables` birleşimi, çocuk kazanır; `relationships` birleşimi).
- `status: stale` davranışı: canlıda olmayan tablo; `getSchema`'da ne olacak (varsayılan gizle / `includeStale`?).
- `unbound` bağlantı davranışı: `EBelge_Test` (evdbelge) ve `DWH` → `unbound`; `getSchema`/`sqlgen`/`relations` bu durumda ne döner (boş şema + uyarı mı, hata mı).
- `_NOT` meta anahtarının tablo sayılmaması (mevcut `prod` bloğunda var).
- `schema.yaml` geriye uyum: dosya yoksa eski tek dosyaya düşülsün mü, yoksa doğrudan `schemas/` mı.
- `config.json` `schema` alanı: yeni bağlantılarda yazılacak mı, mevcutlara dokunulacak mı.

Kabul: kararlar yazılı (bu dosyaya veya `TODO.md`'ye not).

### Faz 1 — `src/web/schema.mjs` çekirdek
Bağımlılık: Faz 0. Tüketicilerin (Faz 2–4) API'sini belirler.

- `schemaYamlPath(schemaName)` → `schemas/<schema>.yaml`.
- `loadSchemaYaml(schemaName)` → dosya başına önbellek (`Map`), `extends` birleştirme.
- `invalidateSchemaYaml(schemaName)` → dosya + tabanının önbelleğini temizler.
- `resolveSchemaForConnection(connectionName)` → `schema-bindings.yaml` → `config.json` `schema` → `dbname` türetme (`EVDB`/`EVDO`/`RAPOR`→`evdb`, `EVDO_<n>`→`evdo_data`, `ARC_EVDO_<n>`→`arc_evdo`, `EHACIZ`→`ehaciz`) → `unbound`.
- `yamlForConnection(connectionName)` → şema dosyasının kök bölümlerini döndürür (mevcut `databases.<env>` araması kalkar).
- `isBackupTable(name, def)` → `status: backup|archive` veya `_\d{4}(\d{2})?(\d{2})?$`; elle `status: active` öncelikli.
- `loadCrossJoins()` / `canCrossJoin(fromSchema, toSchema)` → yönlü izin.
- `syncBindings()` → `config.json` bağlantılarıyla `schema-bindings.yaml` güncelle/sil.
- `syncSchema(connectionName)` → canlı metadata'yı YAML'a yazar; `description`, `note`, `verified` ilişkiler, `business_keys` korunur; canlıda olmayan tablolar `status: stale`.
- `getSchema(connection, database, { includeBackups, offline, includeRowCounts })` → yedek filtre, `offline`'da canlı metadata sorgusu yok.
- `clearSchemaCache` → tüm şema önbelleklerini temizler.

Risk: `yamlCache` tek global → dosya başına `Map`'e geçiş; `getSchema` içindeki canlı metadata birleştirme akışı (satır ~613) yeniden düzenlenir. `impact` upstream zorunlu.

Kabul: mevcut `/api/schema` aynı çıktıyı verir (yedekler hariç); `offline` ile canlı bağlantı olmadan çalışır.

### Faz 2 — `src/web/relations.mjs`
Bağımlılık: Faz 1 (`resolveSchemaForConnection`, `loadSchemaYaml`, `invalidateSchemaYaml`, `isBackupTable`, `canCrossJoin`).

- `resolveEnv` → şema dosyası çözümü.
- `applyRelationToYaml` / `removeRelationFromYaml` / `locateTableBlock` / `locateRelationBlock` girintileri: `databases`(0)→env(2)→`tables`(4)→tablo(6)→`relationships`(8)→öğe(10) yerine kök `tables`(0)→tablo(2)→`relationships`(4)→öğe(6).
- `saveRelations`, `addRelation`, `deleteRelation`, `updateRelation`, `recordDetectedRelations`, `findNewDetectedRelations` → bağlantıdan şema dosyası.
- Tespit filtresi: aynı şema aktif tablolar; yedek ve izinsiz çapraz şema hariç.

Risk: YAML metin düzenleme girinti sabitleri; yanlış girinti dosyayı bozar. `readSchemaText` yolu da değişir.

Kabul: ilişki ekle/sil/güncelle `schemas/<schema>.yaml`'a yazar; yedek tablo ilişkisi kaydedilmez.

### Faz 3 — `src/web/sqlgen.mjs` + `src/web/server.mjs` sqlgen uçları
Bağımlılık: Faz 1, Faz 2.

- `generateSql` / `buildCustomSql`: yalnız şema aktif tabloları + ilişkileri; canlı bağlantı gerektirmez.
- `/api/sqlgen` ve `/api/sqlgen/custom`: `getSchema` + `fetchTableMeta` (`getTableDetail`) bağımlılığı kaldırılır/opsiyonel; `columnsByTable` YAML kolonlarından üretilir.
- Yedek tablo ve izinsiz çapraz join önerilmez.

Risk: `fetchTableMeta` canlı kolon doğrulaması yapıyordu; YAML kolonları eksikse doğrulama zayıflar. `offline` modda `columnsByTable` boş kalırsa ilişki kenarları düşer.

Kabul: canlı bağlantı kapalıyken `/api/sqlgen` çalışır; yedek tablo SQL'e girmez.

### Faz 4 — `src/server.js` + `src/mcp/stdio.mjs`
Bağımlılık: Faz 1.

- `loadSchema()` → tüm `schemas/*.yaml` (veya `_base` + şema dosyaları).
- `describe_schema`: `schema` parametresi; geriye uyum için `environment` kabul; yedek tablolar varsayılan gizli.
- `schemaText` / `schemaTables` uyarlaması.
- `stdio.mjs`: `recordDetectedRelations` bağlantı adıyla çağrılıyor → yol çözümü değişir, kod değişikliği gerekmez; doğrula.

Risk: `describe_schema` `environment: z.enum(['test','prod'])` şeması; `schema` + `environment` birlikte gelirse öncelik.

Kabul: `describe_schema({schema:'evdb'})` çalışır; eski `environment` çağrısı kırılmaz.

### Faz 5 — Zamanlayıcı (`src/web/server.mjs`)
Bağımlılık: Faz 1 (`syncSchema`, `syncBindings`).

- 24 saatte bir `syncSchema` + `syncBindings`; `DATABASEMCP_SCHEMA_SYNC_MS` (0/negatif = kapalı).
- `server.listen` sonrası kurulum; kapanışta `clearInterval`.

Risk: Sybase her senkronizasyonda JVM açar; tüm bağlantılar için sıralı çalıştırma, hata tek bağlantıyı durdurmamalı.

Kabul: env ile kapatılabilir; kapanışta interval temizlenir.

### Faz 6 — Geçiş scripti
Bağımlılık: Faz 1–5 (yeni format hazır).

- `schema.yaml` → `schemas/_base.yaml`, `evdb.yaml` (test+prod birleşik, `verified` öncelikli, `ARC_*` için test'teki `ARSIVOID`/`primary_key` ve zengin ilişkiler korunur), `arc_evdo.yaml` (`ARC_*`), tarih ekli tablolar `status: backup`.
- `schema-bindings.yaml`, `schema-cross-joins.yaml` üret.
- `evdo_data.yaml` / `ehaciz.yaml` iskeletleri.
- `schema.yaml.bak`.

Risk: 5892 satırlık dosya; `_NOT` meta anahtarı; test/prod çakışmaları. Script idempotent olmalı, `.bak` varsa üzerine yazmamalı.

Kabul: yeni dosyalar `loadSchemaYaml` ile yüklenir; tablo/ilişki sayıları eski dosyayla tutarlı.

### Faz 7 — Doğrulama ve kapanış
Bağımlılık: tümü.

- Test/derleme tek seferde.
- `detect_changes --scope all` (GitNexus).
- `TODO.md` işaretleme.
- Commit.
