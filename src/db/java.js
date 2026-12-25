'use strict';

/**
 * Java çalıştırılabilir dosyasını çözer ve süreç ortamına uygular.
 *
 * Öncelik sırası:
 *   1. Proje kökündeki `java.config.json` içindeki `javaHome` (varsa)
 *   2. `JAVA_HOME` ortam değişkeni
 *   3. `PATH` üzerindeki `java`
 *
 * `node-sybase` köprüyü `spawn('java', ...)` ile başlattığı için, seçilen
 * Java'nın `bin` dizini `applyJavaEnv()` ile PATH'in başına eklenir.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PROJECT_ROOT = path.join(__dirname, '..', '..');
const CONFIG_PATH = path.join(PROJECT_ROOT, 'java.config.json');
const MIN_MAJOR = 21;

/** java.config.json içinden javaHome değerini okur; yoksa/geçersizse null. */
function readConfigJavaHome() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return null;
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    const home = data && typeof data.javaHome === 'string' ? data.javaHome.trim() : '';
    return home || null;
  } catch {
    return null;
  }
}

/** Verilen javaHome altındaki java çalıştırılabilir yolunu döndürür (yoksa null). */
function javaBinFromHome(home) {
  if (!home) return null;
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const bin = path.join(home, 'bin', exe);
  return fs.existsSync(bin) ? bin : null;
}

/** PATH üzerindeki java çalıştırılabilir yolunu döndürür (yoksa null). */
function findJavaOnPath() {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const pathVar = process.env.PATH || process.env.Path || '';
  for (const dir of pathVar.split(path.delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    const bin = path.join(clean, exe);
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

/** `java -version` çıktısından major sürümü çıkarır (bulunamazsa null). */
function detectMajor(bin) {
  try {
    const r = spawnSync(bin, ['-version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const text = `${r.stdout || ''}\n${r.stderr || ''}`;
    const m = /version "(\d+)(?:\.(\d+))?/.exec(text);
    if (!m) return null;
    let major = Number(m[1]);
    if (major === 1 && m[2]) major = Number(m[2]); // 1.8 -> 8
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

/**
 * Kullanılacak Java'yı çözer.
 * @returns {{bin: string, home: string|null, major: number|null, source: string}|null}
 */
function resolveJava() {
  const candidates = [];

  const cfgHome = readConfigJavaHome();
  if (cfgHome) {
    const bin = javaBinFromHome(cfgHome);
    if (bin) candidates.push({ bin, home: cfgHome, source: 'java.config.json' });
  }

  const envHome = process.env.JAVA_HOME;
  if (envHome) {
    const bin = javaBinFromHome(envHome);
    if (bin) candidates.push({ bin, home: envHome, source: 'JAVA_HOME' });
  }

  const pathBin = findJavaOnPath();
  if (pathBin) {
    candidates.push({
      bin: pathBin,
      home: path.dirname(path.dirname(pathBin)),
      source: 'PATH',
    });
  }

  let fallback = null;
  for (const c of candidates) {
    const entry = { ...c, major: detectMajor(c.bin) };
    if (entry.major != null && entry.major >= MIN_MAJOR) return entry;
    if (!fallback) fallback = entry;
  }
  return fallback;
}

/**
 * Seçilen Java'yı süreç ortamına uygular: JAVA_HOME ayarlanır ve java bin
 * dizini PATH'in başına eklenir. Böylece `spawn('java', ...)` doğru sürümü
 * kullanır.
 * @returns {{bin: string, home: string|null, major: number|null, source: string}|null}
 */
function applyJavaEnv() {
  const resolved = resolveJava();
  if (!resolved) return null;

  if (resolved.home) process.env.JAVA_HOME = resolved.home;

  const binDir = path.dirname(resolved.bin);
  const pathKey =
    Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const current = process.env[pathKey] || '';
  const norm = (p) =>
    process.platform === 'win32' ? p.toLowerCase() : p;
  const parts = current.split(path.delimiter).filter(Boolean);
  const already = parts.some(
    (p) => norm(p.trim().replace(/^"|"$/g, '')) === norm(binDir),
  );
  if (!already) {
    process.env[pathKey] = binDir + path.delimiter + current;
  }

  return resolved;
}

module.exports = {
  CONFIG_PATH,
  MIN_MAJOR,
  readConfigJavaHome,
  resolveJava,
  applyJavaEnv,
};
