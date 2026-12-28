# TODO — Dokümantasyon ve Platform Kurulumu

Plan: `dokumantasyon-ve-kurulum-plani.md` (proje kökü)

## Kararlar
- [x] MCP entrypoint: **ikisi de** desteklenecek (`src/server.js` 7 araç, `src/mcp/stdio.mjs` 5 araç); dokümanlarda ayrı ayrı anlatılacak.
- [x] Web varsayılan `HOST`: **127.0.0.1** (güvenlik); LAN erişimi `HOST=0.0.0.0` ile açıkça belirtilecek. Kod (`src/web/server.mjs`), `web.sh`, `start.cmd` ve dokümanlar hizalanacak.
- [x] FreeTDS/`tsql` gereksinimi kaldırılacak; Sybase için **Java 21+** ve `java.config.json`/`JAVA_HOME`/`PATH` dokümante edilecek, scriptlerde kontrol edilecek.
- [x] Node.js **20.11+** gereksinimi `package.json` `engines` ve kurulum scriptlerinde kontrol edilecek.
- [x] Geliştirmeler yeni branch'te yapılacak: `engint/dokumantasyon-kurulum`.

## Faz 0 — Kararlar ve Envanter Matrisi
- [ ] Doküman yapısı: `README.md`, `HELP.md`, `docs/{KURULUM,KONFIGURASYON,MCP-ARACLARI,WEB-ARAYUZU,SEMA,ISTEMCI-ENTEGRASYONU,GELISTIRME}.md`
- [ ] Kod envanteri matrisi: MCP araçları, web API route'ları, UI sekmeleri, env değişkenleri, config/şema alanları, scriptler → doküman eşleşmeleri
- [ ] `opencode.json` makineye özel mutlak yoldan arındırılıp örnek/şablon haline getirilecek
- [ ] `config.example.json` içindeki `environment` alanı dokümanla hizalanacak

## Faz 1 — Dokümantasyon
- [ ] `README.md` güncelle: düzeltilmiş gereksinimler (Git, Node 20.11+, Java 21+; FreeTDS yok), Linux/Windows kurulum, iki MCP entrypoint, web özellikleri, şema özeti, konfigürasyon, env özeti, güvenlik, proje yapısı
- [ ] `HELP.md` yeniden yaz: 7 MCP aracı (`src/server.js`) + 5 stdio aracı (`src/mcp/stdio.mjs`), örnekler, ortam kuralları, charset/ssl/timeout, master anahtar (güncel), hata ayıklama, dosya yapısı; `stdio.mjs` `help` çıktısıyla uyum
- [ ] `docs/KURULUM.md`: Linux/macOS/Windows adım adım kurulum, Java 21 + `java.config.json`, ilk çalıştırma, yükseltme, sorun giderme
- [ ] `docs/KONFIGURASYON.md`: tüm config/şema dosyası alanları, global/proje/`DATABASEMCP_CONFIG`, `XDG_CONFIG_HOME`, tüm ortam değişkenleri tablosu
- [ ] `docs/MCP-ARACLARI.md`: iki entrypoint'in araçları, parametreleri, çıktıları, örnekleri
- [ ] `docs/WEB-ARAYUZU.md`: tüm sekmeler/özellikler + tam API endpoint tablosu, `HOST`/güvenlik notu
- [ ] `docs/SEMA.md`: `schemas/*.yaml`, `_base.yaml`/`extends`, `schema-bindings.yaml`, `schema-cross-joins.yaml`, backup/stale/unbound, sync, ilişkiler, sqlgen, geçiş
- [ ] `docs/ISTEMCI-ENTEGRASYONU.md`: OpenCode/Claude Desktop/VS Code-Cursor örnekleri (Linux + Windows), entrypoint seçimi
- [ ] `docs/GELISTIRME.md`: proje yapısı, komutlar, doğrulama, katkı kuralları
- [ ] Örnek şema şablonları (`docs/` veya `examples/` altında)

## Faz 2 — Linux / macOS Scriptleri
- [ ] `install-linux.sh`: Node >=20.11 kontrolü, Java 21 kontrolü/yönlendirme, FreeTDS kaldırma
- [ ] `install.sh`: Node >=20.11 ve Java 21 kontrolü, `~/.config/databaseMCP/schemas/` oluşturma, `--help` yazım düzeltmeleri
- [ ] `run.sh`/`web.sh`/`stop.sh`/`status.sh`: `HOST=127.0.0.1` hizası, Java köprüsü kapatma, Java/Node/şema durumu
- [ ] `scripts/doctor.mjs` (cross-platform) + `status.sh` entegrasyonu
- [ ] `.sh` dosyalarında `chmod +x`, LF, `shellcheck`

## Faz 3 — Windows Scriptleri
- [ ] `install-windows.ps1`: Node >=20.11 + Java 21 kontrolü, `java.config.json` yönlendirmesi, `XDG_CONFIG_HOME` hizası, `-ForceKey`, kurulum sonrası doğrulama
- [ ] `install.cmd`: Node/Java kontrolü, şema dizini, `--force-key`, hata durumları
- [ ] `run.cmd` (MCP stdio) ekle
- [ ] `start.cmd` netleştir (web) / `web.cmd` ekle; `HOST=127.0.0.1` varsayılanı
- [ ] `status.cmd` parite (Node/Java 21/anahtar/config/şema/bağlantı/web/MCP)
- [ ] `stop.cmd` doğrula/genişlet (web + Java + `all` MCP)
- [ ] `package.json` scriptlerini platformdan bağımsız yap (`node` tabanlı)
- [ ] `.gitattributes` ekle (`*.sh` LF, `*.cmd`/`*.ps1` CRLF)

## Faz 4 — Şema ve İlk Kurulum
- [ ] Install scriptleri `~/.config/databaseMCP/schemas/` dizinini oluştursun
- [ ] Repo'ya gizli veri içermeyen örnek şema/bindings/cross-joins dosyaları ekle
- [ ] İlk kurulum akışını dokümante et (`install` → config/Erişimler → şema → web/MCP)
- [ ] Global/proje config önceliği ve `XDG_CONFIG_HOME` davranışını netleştir

## Faz 5 — Doğrulama ve Kapanış
- [ ] `scripts/check-docs.mjs`: araç/route/env/config envanterinin dokümanlarda varlığını doğrula; `npm run docs:check`
- [ ] `scripts/smoke-test.mjs`: kritik modül importları, web `/api/about` vb., iki MCP entrypoint `initialize` + `tools/list`
- [ ] CI (GitHub Actions): Linux + Windows matrisi (`npm ci`, `docs:check`, smoke test, shellcheck)
- [ ] Taze kurulum doğrulaması: Linux (Docker/temiz dizin) ve Windows (temiz PowerShell/cmd) senaryoları
- [ ] README/HELP/docs komut ve link doğrulaması; yazım/çelişki taraması
- [ ] `TODO.md` işaretle ve commit
