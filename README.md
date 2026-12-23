# databaseMCP

PostgreSQL ve Sybase (FreeTDS) veritabanları için **MCP (Model Context Protocol)** stdio sunucusu.
Araçlara sorgu kurarken bağlam ekler: ortam bazlı bağlantı grupları, şifreli kimlik bilgileri ve
insan/makinaların okuyabileceği global şema tanımı.

> Detaylı kullanım kılavuzu için bakın: [HELP.md](./HELP.md)

## Özellikler

- **İki veritabanı**: PostgreSQL (`pg`) ve Sybase (FreeTDS `tsql` üzerinden `node-sybase`).
- **Araçlar**:
  - `list_tables` — bir bağlantıdaki kullanıcı tablolarını listeler
  - `describe_table` — tablo tanımı (sütunlar)
  - `describe_schema` — global şema (`schema.yaml`) tanımı, sorgu bağlamı
  - `run_query` — okuma (SELECT)
  - `execute` — yazma / DDL (test ortamında; prod bağlantısında reddedilir)
  - `export_query` — SELECT → `.xlsx`/`.csv` (`output/` klasörüne)
  - `import_file_to_table` — `.csv`/`.xlsx` → tabloya toplu ekleme (prod reddedilir)
- **GO batch ayırıcısı (Sybase)**: satırdaki `GO` batch sınırı olarak işlenir; birden
  çok sorgu aynı anda çalıştırılır ve tüm result setler `resultSets` olarak döner.
- **Ortam grupları**: bağlantılar `test` / `prod` anahtarları altında tanımlanır; her bağlantının
  `environment` bilgisini ayrı tekrar yazmaya gerek yoktur.
- **Çift katman konfigürasyon**:
  - **Global** (`~/.config/databaseMCP/config.json`) — paylaşım bağlantıları. Git'e düşmez.
  - **Proje** (`./config.json` veya `DATABASEMCP_CONFIG`) — projeye özel bağlantılar.
  - Proje bağlantısı, aynı adlı global bağlantının üzerine yazar.
- **Şifreler ayrı dosyada**: `config.json` artık **şifre içermez** ve başkalarıyla PAYLAŞILABİLİR.
  Şifreler, her bağlantının `id` alanıyla eşleştiği ayrı bir `dbpassword.json` dosyasında
  (`{ "<id>": "enc:..." }`) tutulur. `config.json` ile aynı dizindedir:
  global için `~/.config/databaseMCP/dbpassword.json`, proje için proje dizinindedir.
  Düz metin ya da `enc:` yazılan şifreler sunucu başladığında otomatik olarak bu dosyaya taşınır.

## Kurulum

Tek komutla kurulum (**Linux / macOS** — `git`, Node.js 20.11+ ve npm gerekir):

```bash
curl -fsSL https://raw.githubusercontent.com/engintalay/databaseMCP/master/install-linux.sh | bash
```

Betik, repoyu `~/databaseMCP` altına klonlar (varsa `git pull --ff-only` ile günceller),
ardından `./install.sh` çalıştırır. Farklı konum için `DATABASEMCP_DIR=/yol curl ... | bash`.

Tek komutla kurulum (**Windows / PowerShell** — `git`, Node.js 20.11+ ve npm gerekir):

```powershell
irm https://raw.githubusercontent.com/engintalay/databaseMCP/master/install-windows.ps1 | iex
```

Betik, repoyu `%USERPROFILE%\databaseMCP` altına klonlar/günceller, `npm ci` çalıştırır
ve master anahtar yoksa üretir. Farklı konum için `$env:DATABASEMCP_DIR='C:\yol'` ayarlayın.
Kurulum sonrası: web arayüzü `node src\web\server.mjs`, MCP sunucusu `node src\server.js`.

### Manuel kurulum

Repoyu klonladıysanız:

```bash
./install.sh            # bağımlılıkları kurar, master anahtar üretir
# veya
npm run install:deps
```

`install.sh` şunları yapar:

1. `node` / `npm` var mı kontrol eder.
2. `npm ci` (veya `package-lock.json` yoksa `npm install`) ile node_modules kurar.
3. FreeTDS (`tsql`) var mı kontrol eder — Sybase için gerekli.
4. Master anahtar üretir: `~/.config/databaseMCP/master.key` (izin `0600`).
   Zaten varsa `--force-key` verilmedikçe dokunmaz.
5. Mevcut şifreli değerleri (global + proje config VE dbpassword.json) yeni anahtarla yeniden şifreler.

```bash
./install.sh --force-key   # master anahtarını yenile (rotasyon)
./install.sh --help
```

## Çalıştırma

```bash
./run.sh            # sunucuyu başlat (stdio)
./status.sh         # durum: node, anahtar, config, bağlantılar
./stop.sh           # çalışan sunucuyu durdur
# veya
npm run start       # (= ./run.sh)
npm run status
npm run stop
```

## Web arayüzü

MCP istemcisi olmadan, tarayıcıdan sorgu çalıştırmak için yerel arayüz:

```bash
./web.sh start      # http://127.0.0.1:7788
./web.sh status
./web.sh stop
# veya
npm run web
npm run web:status
npm run web:stop
```

Arayüz özellikleri:

- Bağlantı ve veritabanı (VT) seçimi; sorgular seçili VT üzerinde çalışır
- Şema gezgini: tablolar, kolonlar, indeksler (kapsadığı kolonlarla), örnek veri
- **İlişkiler** sekmesi: `schema.yaml`'dan gelen kesin ilişkiler + tahminler
  (tahminler soluk gösterilir, hiçbir işlem onlara dayanmaz)
- **İlişki ekle / güncelle**: formdan `schema.yaml`'a yazar; `source: verified` +
  `confidence: high` olanlar kesin sayılır. Tahmin satırındaki **Kesinleştir**
  düğmesi ilişkiyi doğrulanmış olarak kaydeder.
- Taranan/çalıştırılan SQL'lerdeki `JOIN ... ON a.kolon = b.kolon` eşleşmeleri
  toplu otomatik kaydedilmez; her ilişki düzenlenebilir taslak olarak sunulur ve
  tek tek `source: detected` (tahmin) olarak eklenir (MCP stdio yolu detected
  olarak doğrudan kaydeder); mevcut doğrulanmış kayıtlar ezilmez.
- **Erişimler** ekranı: bağlantı ekleme/güncelleme/silme ve test (şifre şifreli saklanır)
- **Debug** düğmesi: son sorgunun **ham servis (sürücü) sonucunu** JSON olarak gösterir
- **Satır sayıları varsayılan olarak çekilmez** (hiçbir tabloya `COUNT(*)` atılmaz):
  gerekirse kenar çubuğundaki işaretlemeyle katalog tahmininden (Sybase `systabstats`,
  PG `pg_class.reltuples`), tablo başlığındaki düğmeyle tek tablo için `sp_spaceused` /
  `reltuples` ile yaklaşık değer alınır.
- **İşlem Günlüğü** sekmesi: sorgu/plan/şema/SQL üretme işlemlerinin süre, bağlantı,
  satır sayısı ve hata kayıtlarını gösterir (filtre, temizle, 2 sn otomatik yenileme).
  SQL string literal'leri maskelenir, sonuç satırları loglanmaz. Ayrıntılı stderr
  logu için `DATABASEMCP_DEBUG=1`; kapasite `DATABASEMCP_TRACE_MAX` (varsayılan 500).
- **Audit logu (dosya)**: her işlem (tarih, oturum başlığı, VT, sorgu, başarı, süre,
  satır sayısı) ayar klasöründeki `logs/audit-<gün>.log` dosyasına yazılır
  (web + MCP sorguları dahil). SQL literal'leri maskelenir. Kapatmak için
  `DATABASEMCP_AUDIT_LOG=0`; dizin `DATABASEMCP_AUDIT_LOG_DIR`, oturum başlığı
  `DATABASEMCP_SESSION_TITLE` ile değiştirilir.
- **Hakkında** ekranı: sürüm, lisans, Node.js sürümü ve GitHub bağlantısı

Varsayılan olarak yalnızca `127.0.0.1`'e bağlanır. `PORT` ve `HOST` ortam
değişkenleriyle değiştirilebilir.

## Master anahtar

Şifreli değerleri çözen aktif anahtar şu sırayla bulunur (yüksek → düşük öncelik):

1. Ortam değişkeni `DATABASEMCP_MASTER_KEY` (hex, 32 byte / 64 hex karakter)
2. Global dosya `~/.config/databaseMCP/master.key` (hex, 32 byte)
3. (legacy) Kod içinde gömülü eski anahtar — **SADECE** geriye uyum için çözmek kullanılır

Aktif anahtar bulunamazsa sunucu **başlatmaz** (fail-closed).

### Anahtar rotasyonu (`--force-key`)

Anahtar yenilediğinizde eski şifreli değerler kaybolmaz: `install.sh` önceki anahtarı yakalar,
göç scripti (`scripts/migrate-keys.js`) onu `DATABASEMCP_OLD_KEY` ile kullanarak değerleri çözer ve
yeni anahtarla yeniden şifreler. Hem `config.json` içindeki `enc:...` değerler hem de
`dbpassword.json` (`{ id: enc:... }`) yeniden şifrelenir. Göç **başarılıysan** yeni anahtar
`master.key`'e yazılır.

- Göç sırasında çözülemeyen bir değer varsa, script **yazmadan durur** (çıkış kodu `1`) — böylece
  kısmi/bozuk config veya anahtar kayması veri kaybına yol açmaz.
- Göç başarısızsa `master.key` **değiştirilmez**; eski anahtarla veriler hâlâ çözülebilir.

## Konfigürasyon

Gerçek konfigürasyon dosyası (`config.json`) artık şifre içermediği için paylaşılabilir, ancak
yine de Git'e düşmez (bkz. `.gitignore`). Örnek yapı için
[config.example.json](./config.example.json) bakın.

```jsonc
{
  "test":  { "connections": { "bağlantı_adi": { "type": "pg", "host": "...", "port": 5432, "database": "...", "user": "...", "charset": "UTF-8", "id": "bağlantı-uuid", "environment": "test" } } },
  "prod":  { "connections": { "bağlantı_adi": { "type": "sybase", "host": "...", "port": 5000, "dbname": "...", "username": "...", "charset": "cp1254", "id": "bağlantı-uuid", "environment": "prod" } } }
}
```

`charset` (kod seti) alanı isteğe bağlıdır; verilmezse `sybase` için `cp1254`, diğer tipler
için `UTF-8` kullanılır. Sybase'de değer JDBC köprüsüne `sybaseConfig.properties` üzerinden
iletilir; PostgreSQL'de `client_encoding` olarak uygulanır.

Yukarıdaki örnek **şifresiz**dir ve başkalarıyla paylaşılabilir. Şifreler `id` alanıyla
eşleştiği `dbpassword.json` dosyasına yazılır:

```jsonc
{ "bağlantı-uuid": "enc:iv:ct:tag" }
```

`id` eksikse otomatik üretilir ve `config.json`'a yazılır. Şifreyi iki şekilde ekleyebilirsiniz:

- **Düz metin** `password` alanı olarak `config.json`'a yazın — sunucu başladığında şifrelenip
  `dbpassword.json`'a taşınır ve `config.json`'dan silinir.
- Veya doğrudan `dbpassword.json`'a `{ "<id>": "enc:..." }` olarak ekleyin.

## Güvenlik

- Anahtara (veya `DATABASEMCP_MASTER_KEY`) erişen herkes VT şifrelerini çözebilir. Anahtarı
  paylaşmayın. `master.key` (izin `0600`) ve `dbpassword.json` dosyaları asla Git'e düşmez
  (`.gitignore`).
- `config.json` artık şifre içermez; paylaşımı güvenlidir. Yedekleme/taşıma sırasında
  **`dbpassword.json` ve `master.key` birlikte** taşınmalıdır — biri olmadan şifreler çözülemez.
- `execute` ve `import_file_to_table` araçları **prod** bağlantısında reddedilir.

## Proje yapısı

```
install.sh            # bağımlılık + master anahtar + göç
run.sh / stop.sh      # sunucu başlat/dur
status.sh             # durum raporu
web.sh                # yerel web arayüzü (start/stop/status)
public/               # web arayüzü (index.html)
src/web/server.mjs    # web arayüzü HTTP sunucusu
scripts/migrate-keys.js   # şifreli değerleri yeni anahtarla yenile (config + dbpassword.json, fail-closed)
src/crypto.js         # AES-256-GCM şifreleme + anahtar yönetimi
src/config.js         # global + proje konfigürasyonu (şifreleri dbpassword.json'a ayırır)
src/server.js         # MCP sunucusu ve araçlar
src/db/{pg,sybase}.js # veritabanı sürücüleri
config.example.json   # şifresiz, paylaşılabilir örnek config
HELP.md               # detaylı kullanım kılavuzu
```

## Lisans

ISC
