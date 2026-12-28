# databaseMCP — Dokümantasyon ve Platform Kurulum Planı

## Amaç

1. Kodda bulunan **tüm özelliklerin** (MCP araçları, web arayüzü, şema sistemi, güvenlik/anahtar yönetimi, ortam değişkenleri, API uçları, scriptler) dokümante edildiğinden emin olmak.
2. **Linux/macOS** ve **Windows** üzerinde kurulumun tek komutla ve sorunsuz çalışmasını sağlamak; scriptleri platform paritesine getirmek.
3. Dokümanlarla kodun zamanla ayrışmaması için otomatik doğrulama (docs check + doctor + smoke test) eklemek.

> Kapsam: dokümantasyon, kurulum/çalıştırma scriptleri, küçük tutarlılık düzeltmeleri ve doğrulama otomasyonu. Yeni iş özelliği geliştirilmeyecek.

---

## Mevcut Durum Tespitleri

| # | Bulgu | Kanıt / Dosya |
|---|---|---|
| 1 | `HELP.md` "6 araç" diyor; `src/server.js` artık **7 araç** sunuyor (`describe_schema` eklenmiş). | `HELP.md` §5, `src/server.js` |
| 2 | `src/mcp/stdio.mjs` ayrı bir MCP sunucusu ve **5 araç** (`list_connections`, `select_connection`, `execute_query`, `debug_last_query`, `help`) — hiçbir dokümanda anlatılmıyor. Hangi entrypoint'in ne zaman kullanılacağı belirsiz. | `src/mcp/stdio.mjs`, `opencode.json` |
| 3 | `HELP.md` master anahtarın "kod içinde gömülü" olduğunu söylüyor; güncel sistem `DATABASEMCP_MASTER_KEY` → `~/.config/databaseMCP/master.key` → legacy fallback. | `HELP.md` §4, `src/crypto.js`, `README.md` |
| 4 | FreeTDS/`tsql` gereksinimi **artık geçerli değil**. Sybase `node-sybase` + Java/JDBC köprüsü (`JavaSybaseLink.jar`) kullanıyor; kodda `tsql`/`bcp` kullanımı yok. Buna rağmen README, HELP, `install.sh`, `status.sh`, `install.cmd`, `status.cmd` FreeTDS diyor. | `package.json` (node-sybase), `src/db/sybase.js`, `vendor/`, `node_modules/node-sybase` |
| 5 | Gerçek Sybase gereksinimi **Java 21+** (`MIN_MAJOR = 21`) ve `java.config.json` → `JAVA_HOME` → `PATH` çözümü. README'de Java hiç yok; hiçbir install scripti Java kontrolü/uyarısı yapmıyor. | `src/db/java.js`, `java.config.example.json` |
| 6 | Node.js 20.11+ gereksinimi hiçbir scriptte **sürüm kontrolü** olarak yok (sadece varlık kontrolü). | `install.sh`, `install-linux.sh`, `install.cmd`, `install-windows.ps1` |
| 7 | Windows paritesi eksik: MCP stdio için `run.cmd` yok; `start.cmd` web arayüzünü başlatıyor (isim karışıklığı); `npm run start/web/...` scriptleri `bash` çağırdığı için Windows'ta çalışmaz. | `package.json`, `start.cmd`, `*.sh` |
| 8 | Kurulum scriptleri `~/.config/databaseMCP/` altında `config.json` / `schemas/` oluşturmuyor; ilk çalıştırma akışı (config nasıl yazılır, Web "Erişimler" ekranı) dokümante edilmemiş. | `install.sh`, `install-windows.ps1` |
| 9 | Şema sistemi dokümante değil: `~/.config/databaseMCP/schemas/*.yaml`, `_base.yaml` + `extends`, `schema-bindings.yaml`, `schema-cross-joins.yaml`, `syncSchema`, `status: backup/stale`, `unbound`, yedek tablo filtreleme. Repo'da örnek şema şablonu yok. | `src/web/schema.mjs`, `schema-ayirma-plani.md` |
| 10 | Web arayüzü yeni özellikleri (SQL Üret, İlişki Tara, Grafik, Plan, İşlem Günlüğü, audit log, şema senkronizasyonu) README'de kısmen var, HELP'te yok. `src/web/server.mjs` başındaki API listesi eksik (`/api/relations*`, `/api/sqlgen*`, `/api/plan`, `/api/trace*`). | `public/`, `src/web/server.mjs` |
| 11 | Ortam değişkenleri eksik/dağınık: `DATABASEMCP_TEST_TIMEOUT_MS`, `DATABASEMCP_QUERY_TIMEOUT_MS`, `DATABASEMCP_PLAN_TIMEOUT_MS`, `DATABASEMCP_SCHEMA_TTL_MS`, `DATABASEMCP_SCHEMA_SYNC_MS`, `DATABASEMCP_TRACE_SQL_MAX`, `DATABASEMCP_AUDIT_LOG`, `DATABASEMCP_AUDIT_LOG_DIR`, `DATABASEMCP_SESSION_TITLE`, `XDG_CONFIG_HOME`, `JAVA_HOME`, `HOST`, `PORT` vb. tek bir yerde listelenmemiş. | `src/**` |
| 12 | Web varsayılan `HOST` çelişkisi: `README.md` ve `src/web/server.mjs` yorumu `127.0.0.1` diyor; kod, `web.sh`, `start.cmd` varsayılanı `0.0.0.0`. | `README.md`, `src/web/server.mjs:64-65`, `web.sh`, `start.cmd` |
| 13 | `opencode.json` makineye özel mutlak yol (`/home/engin/...`) ve `disabled: true` içeriyor; örnek/şablon olarak ayrılmalı. | `opencode.json` |
| 14 | `config.example.json` içinde `environment` alanı bağlantı içinde tekrar ediyor; HELP "ortam anahtardan gelir, elle yazılmaz" diyor. | `config.example.json`, `HELP.md` §4 |
| 15 | README/HELP güncel dosya yapısını yansıtmıyor (`src/web/*`, `src/mcp/*`, `vendor/`, `java.config.example.json`, `public/app.js` yok; `src/config.js`/`src/crypto.js` ile `.mjs` ikilisi karışık). | `README.md`, `HELP.md`, `git ls-files` |

---

## Faz 0 — Kararlar ve Envanter Matrisi

- [ ] **Doküman yapısı kararı**:
  - `README.md` → kısa tanıtım + hızlı başlangıç (Linux/Windows) + özellik özeti + doküman linkleri.
  - `HELP.md` → MCP kullanım kılavuzu (asıl "gerçeklik kaynağı"; `stdio help` aracının döndürdüğü içerikle uyumlu).
  - `docs/KURULUM.md` → Linux/macOS/Windows adım adım kurulum, gereksinimler, ilk çalıştırma, sorun giderme.
  - `docs/KONFIGURASYON.md` → config.json, dbpassword.json, master.key, şema dosyaları, tüm alanlar ve ortam değişkenleri.
  - `docs/MCP-ARACLARI.md` (veya HELP içinde) → `src/server.js` (7 araç) ve `src/mcp/stdio.mjs` (5 araç) ayrı ayrı, örnekli.
  - `docs/WEB-ARAYUZU.md` → tüm sekmeler/özellikler + API uçları tablosu.
  - `docs/SEMA.md` → `schemas/*.yaml`, `_base.yaml`, bindings, cross-joins, sync, backup/stale/unbound, migration.
  - `docs/ISTEMCI-ENTEGRASYONU.md` → OpenCode, Claude Desktop, VS Code/Cursor MCP örnekleri (Linux + Windows yolları).
  - `docs/GELISTIRME.md` → proje yapısı, test/doğrulama komutları, katkı akışı.
- [ ] **Karar: hangi MCP entrypoint?** `src/server.js` mı `src/mcp/stdio.mjs` mi birincil? İkisi de mi desteklenecek? Dokümanlarda net ayrım ve öneri.
- [ ] **Karar: `HOST` varsayılanı** güvenlik için `127.0.0.1` mi olacak (kod + `web.sh` + `start.cmd` + doküman hizalanır) yoksa `0.0.0.0` kabul edilip doküman mı düzeltilecek? Öneri: `127.0.0.1`; LAN erişimi `HOST=0.0.0.0` ile açıkça belirtilir.
- [ ] **Karar: FreeTDS/`tsql`** gereksiniminden tamamen vazgeçilip tüm doküman/scriptlerden kaldırılacak (Java 21'e geçilecek).
- [ ] **Karar: desteklenen Node sürümü** (README 20.11+ diyor) ve `package.json` `engines` alanı eklenmesi.
- [ ] Kod envanterini çıkar: tüm MCP araç adları, web API route'ları, UI sekmeleri, env değişkenleri, config alanları, scriptler → her birinin doküman hedefiyle eşleştirildiği matris (Faz 5'teki `check-docs` bu matrisi doğrular).

---

## Faz 1 — Dokümantasyonun Güncellenmesi

### 1.1 README.md
- [ ] Kurulum bölümünü Linux/macOS + Windows için tek komut, manuel kurulum ve **gereksinimler** (düzeltilmiş: Git, Node 20.11+, Java 21+, npm; FreeTDS yok) olarak yeniden yaz.
- [ ] MCP sunucuları bölümü: `src/server.js` ve `src/mcp/stdio.mjs` farkları, araç listeleri ve hangi istemci için hangisi.
- [ ] Web arayüzü özelliklerini güncel sekmelerle tamamla (Erişimler, Şema gezgini, İlişkiler, İlişki Tara, SQL Üret, Grafik, İşlem Günlüğü, Hakkında, Debug, şema senkronizasyonu, audit log).
- [ ] Şema sistemi özeti + `docs/SEMA.md` linki.
- [ ] Konfigürasyon: global/proje önceliği, `XDG_CONFIG_HOME`, `schema` alanı, `charset`/`ssl`/timeout alanları; `config.example.json` ile birebir tutarlılık.
- [ ] Ortam değişkenleri özet tablosu (tam liste `docs/KONFIGURASYON.md`'ye link).
- [ ] Güvenlik: master anahtar öncelik sırası, rotasyon, `dbpassword.json` + `master.key` birlikte taşıma, prod salt-okunur kuralı, web `HOST` uyarısı.
- [ ] Proje yapısını güncelle (`src/web`, `src/mcp`, `vendor`, `public/app.js`, `scripts`, `docs`).
- [ ] `opencode.json` yerine `opencode.example.json` (veya dokümanda şablon) kullan; makineye özel dosyayı repo'dan çıkar/örnekleştir.

### 1.2 HELP.md
- [ ] Tamamen gözden geçirip güncelle: 7 MCP aracı (`list_tables`, `describe_table`, `describe_schema`, `run_query`, `execute`, `export_query`, `import_file_to_table`) eksiksiz parametre/çıktı/örneklerle.
- [ ] `src/mcp/stdio.mjs` araçlarını ayrı bölümde anlat (`list_connections`, `select_connection`, `execute_query`, `debug_last_query`, `help`) + akış örneği.
- [ ] `describe_schema` parametreleri (`schema`/`environment`), şema dosyası davranışı, backup/stale/unbound.
- [ ] Ortam kuralları tablosu (test/prod), `charset`, `ssl`, limit/TOP davranışı, GO batch, resultSets.
- [ ] Master anahtar ve şifreleme bölümünü gerçek implementasyonla düzelt (gömülü anahtar iddiasını kaldır).
- [ ] Hata ayıklama tablosunu güncel hata mesajlarıyla genişlet; güncel dosya yapısı.
- [ ] `stdio.mjs` `help` aracının döndürdüğü metni HELP.md ile uyumlu hale getir (tek kaynak veya senkron kontrolü).

### 1.3 Yeni `docs/` dosyaları
- [ ] `docs/KURULUM.md`: Linux (apt/dnf/pacman/brew), Windows (winget, PowerShell ExecutionPolicy, `curl`/`irm` farkları), Java 21 kurulumu + `java.config.json`, manuel kurulum, kurulum sonrası doğrulama (`status`), yükseltme/güncelleme, kaldırma, sık hatalar.
- [ ] `docs/KONFIGURASYON.md`: tüm config alanları, global/proje/`DATABASEMCP_CONFIG`, `id`, `environment`, `charset`, `ssl`, `schema`, `poolMax` (varsa koddan doğrula), `dbpassword.json`, `master.key`, `java.config.json`, şema dosyaları; **tüm ortam değişkenleri tablosu** (varsayılan + açıklama).
- [ ] `docs/WEB-ARAYUZU.md`: ekran ekran özellikler, kısayollar, API endpoint tablosu (tam liste, metot, parametre, yanıt), güvenlik/`HOST` notu.
- [ ] `docs/SEMA.md`: `schemas/*.yaml` formatı, `_base.yaml` + `extends` birleştirme kuralları, `status: backup/archive/stale/active`, yedek tablo tespiti, `schema-bindings.yaml`, `schema-cross-joins.yaml`, `syncSchema`'nın koruduğu elle girilen alanlar, ilişkiler (`verified/detected`), `sqlgen` davranışı, tek `schema.yaml`'dan geçiş.
- [ ] `docs/ISTEMCI-ENTEGRASYONU.md`: OpenCode (`opencode.json` şablonu), Claude Desktop (`claude_desktop_config.json`), VS Code/Cursor MCP örnekleri; Linux ve Windows mutlak yol örnekleri; `node src/server.js` vs `node src/mcp/stdio.mjs` seçimi.
- [ ] `docs/GELISTIRME.md`: proje yapısı, `npm` komutları, `doctor`/smoke test/CI, yeni araç/route eklerken doküman güncelleme kuralı.
- [ ] `docs/` altında örnek şema dosyaları (`schemas/_base.example.yaml`, `evdb.example.yaml`, `schema-bindings.example.yaml`, `schema-cross-joins.example.yaml`) — kullanıcı kopyalayıp doldurabilsin.

---

## Faz 2 — Linux / macOS Kurulum ve Scriptler

- [ ] `install-linux.sh`:
  - [ ] Node sürüm kontrolü (`>=20.11`) ve macOS/Linux için net kurulum yönlendirmesi.
  - [ ] Java 21 kontrolü + `java.config.json` oluşturma yönlendirmesi/otomatik algılama; FreeTDS kontrolünü kaldır.
  - [ ] `DATABASEMCP_DIR` davranışı, `--force-key` aktarımı, hata durumlarında net mesajlar.
- [ ] `install.sh`:
  - [ ] Node sürüm kontrolü; Java 21 kontrolü (bulunamazsa uyarı + kurulum önerisi, Sybase kullanılmayacaksa devam seçeneği).
  - [ ] `~/.config/databaseMCP` ve `schemas/` dizinini oluştur; `config.json` yoksa örnekten oluşturma/uyarı davranışı (kullanıcı onayı/`--init-config`).
  - [ ] `scripts/migrate-keys.js` akışını koruyarak idempotency ve `--help` metinlerini düzelt (yazım hataları: "Mevcum", "şifrlenir").
- [ ] `run.sh`, `web.sh`, `stop.sh`, `status.sh`:
  - [ ] `HOST` varsayılanını kararlaştırılan değere hizala; `web.sh` ile `server.mjs` tutarlı olsun.
  - [ ] `stop.sh` Java köprüsü çocuk süreçlerini de kapatabilsin (web.sh'teki `pkill -P` mantığıyla tutarlı).
  - [ ] `status.sh` Java 21, Node sürümü, şema dizini, web/MCP durumunu göstersin; ortak `doctor` çıktısını kullansın.
- [ ] Ortak `scripts/doctor.mjs` (cross-platform): Node >=20.11, npm, node_modules, Java >=21 + kaynak (`java.config.json`/`JAVA_HOME`/`PATH`), master anahtar, config, şema dizini, port/çalışan süreçler; `--json` çıktı desteği.
- [ ] Tüm `.sh` dosyalarında `chmod +x`, LF satır sonu, `shellcheck` temizliği.

---

## Faz 3 — Windows Kurulum ve Scriptler

- [ ] `install-windows.ps1`:
  - [ ] Node >=20.11 ve Java 21 kontrolü; eksikse `winget` ile kurulum yönlendirmesi; `java.config.example.json`/`java.config.json` oluşturma.
  - [ ] Master anahtar yolu ve `XDG_CONFIG_HOME` davranışını `install.cmd` ve kodla (Node `os.homedir()/.config`) hizala.
  - [ ] `-ForceKey` parametresi desteği; `DATABASEMCP_DIR` ile idempotent klonlama/güncelleme.
  - [ ] Kurulum sonrası doğrulama (`node scripts\doctor.mjs` veya `status.cmd`).
- [ ] `install.cmd`:
  - [ ] Node/Java kontrolü, şema dizini oluşturma, `--force-key`, hata durumları; PowerShell scriptiyle aynı davranış.
- [ ] Eksik Windows scriptleri:
  - [ ] `run.cmd` → MCP stdio sunucusunu (`node src\server.js`) başlat (Linux `run.sh` karşılığı; `src\mcp\stdio.mjs` için de argüman/seçenek).
  - [ ] `start.cmd` isimlendirmesini netleştir (web arayüzü) veya `web.cmd` ekle; doküman ve README komutlarını buna göre güncelle.
  - [ ] `status.cmd` → Node/Java 21, anahtar, config, şema dizini, bağlantılar, web/MCP durumu (Linux `status.sh` paritesi).
  - [ ] `stop.cmd` → web + Java köprüsü + `all` ile MCP kapatma (mevcut mantığı doğrula/genişlet).
- [ ] `package.json` scriptlerini platformdan bağımsız yap (`node scripts/cli.mjs ...` gibi tek Node giriş noktası veya doğrudan `node src/...`); Windows'ta `npm run` çalışsın.
- [ ] `.gitattributes` ekle: `*.sh text eol=lf`, `*.cmd text eol=crlf`, `*.ps1 text eol=crlf` (veya PowerShell uyumlu), binary jar korunur.
- [ ] Windows'ta UTF-8/ASCII davranışı, PowerShell 5.1 + 7 uyumu, ExecutionPolicy notu dokümante edilsin; scriptler ASCII-safe kalsın.

---

## Faz 4 — Şema ve İlk Kurulum Dosyaları

- [ ] Kurulum scriptleri `~/.config/databaseMCP/schemas/` dizinini oluştursun.
- [ ] Repo'ya örnek/şablon şema dosyaları eklensin (`docs/` veya `examples/` altında); gerçek kullanıcı şemaları gibi gizli veri içermesin.
- [ ] İlk kurulum akışı: `install` → `config.json` oluştur (veya Web "Erişimler" ile bağlantı ekle) → `schemas/` dosyasını koy veya canlı `syncSchema` çalıştır → web/MCP başlat. Bu akış README + `docs/KURULUM.md`'de adım adım.
- [ ] `config.example.json` içindeki `environment` alanını HELP/dokümanla tutarlı hale getir (kaldır veya "opsiyonel/otomatik düzeltilir" olarak açıkla).
- [ ] Global/proje config önceliği, `XDG_CONFIG_HOME`'ın Linux/macOS/Windows'taki davranışı net anlatılsın.

---

## Faz 5 — Doğrulama, Otomasyon ve Kapanış

- [ ] `scripts/check-docs.mjs`: kod kaynaklarından MCP araç adlarını, `stdio.mjs` araçlarını, web API route'larını, `process.env.*` değişkenlerini ve config alanlarını çıkarıp dokümanlarda varlığını kontrol et; eksikte çıkış kodu 1. `package.json`'a `docs:check` ekle.
- [ ] Smoke test scripti (`scripts/smoke-test.mjs`):
  - [ ] `node --check`/import ile kritik modülleri doğrula.
  - [ ] Web sunucuyu geçici portta başlat, `/api/about`, `/api/connections`, `/api/api/...` temel uçlarını çağır.
  - [ ] MCP `src/server.js` ve `src/mcp/stdio.mjs` için `initialize` + `tools/list` stdio testi (config/DB gerektirmeyen seviyede).
- [ ] CI (GitHub Actions) matrisi: `ubuntu-latest` + `windows-latest` → `npm ci`, `npm run docs:check`, smoke test; shell scriptlerinde `shellcheck` (Linux).
- [ ] Taze kurulum doğrulaması:
  - [ ] Linux: temiz kullanıcı/dizin veya Docker container'da `curl ... | bash` + `./web.sh start` + `status`.
  - [ ] Windows: temiz PowerShell oturumunda `irm ... | iex`, `cmd` scriptleri (`install.cmd`, `start.cmd`/`web.cmd`, `run.cmd`, `status.cmd`, `stop.cmd`).
  - [ ] Java 21 yokken Sybase bağlantısı denemesi → net hata mesajı ve dokümantasyon yönlendirmesi.
- [ ] README/HELP/docs içindeki tüm komutları gerçek çıktıyla doğrula; kırık link/yanlış dosya adı/yazım hatası taraması.
- [ ] Son kontrol: `git status` temiz, `TODO.md` güncelle, commit (ve gerekirse kullanıcı onayıyla push).

---

## Teslim Kriterleri (Acceptance)

1. Kodda tanımlı tüm MCP araçları, web API uçları, UI özellikleri, env değişkenleri ve config/şema dosyaları en az bir dokümanda açıklanmış ve `npm run docs:check` geçiyor.
2. `README.md` ve `HELP.md` arasında çelişki yok; eski/yanlış bilgiler (FreeTDS, gömülü anahtar, 6 araç, 127.0.0.1 vs 0.0.0.0) temizlenmiş.
3. Linux/macOS'ta tek komut kurulum + `web.sh`/`run.sh`/`status.sh`/`stop.sh` sorunsuz.
4. Windows'ta PowerShell tek komut kurulum + `install.cmd` + `start.cmd`/`run.cmd` + `status.cmd` + `stop.cmd` sorunsuz; `npm run` scriptleri Windows'ta da çalışıyor.
5. Java 21 ve Node 20.11+ gereksinimleri hem dokümante hem scriptlerde kontrol ediliyor; eksikse net yönlendirme veriliyor.
6. CI'da Linux + Windows smoke testleri yeşil.
