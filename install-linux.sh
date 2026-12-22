#!/usr/bin/env bash
#
# install-linux.sh — databaseMCP tek komutluk kurulum (Linux / macOS).
#
# Kullanım:
#   curl -fsSL https://raw.githubusercontent.com/engintalay/databaseMCP/master/install-linux.sh | bash
#
# Ne yapar:
#   1. git / node / npm var mı kontrol eder
#   2. Repoyu ${DATABASEMCP_DIR:-$HOME/databaseMCP} altına klonlar
#      (dizin zaten bir git klonu ise `git pull --ff-only` ile günceller)
#   3. Klon içinde ./install.sh çalıştırır (npm ci + master anahtar)
#
# Ortam değişkenleri:
#   DATABASEMCP_DIR        Kurulum dizini (varsayılan: $HOME/databaseMCP)
#   DATABASEMCP_REPO_URL   Klonlanacak repo (varsayılan: GitHub)
#
# Betiğe argümanlar ./install.sh'e aktarılır: bash -s -- --force-key
set -euo pipefail

REPO_URL="${DATABASEMCP_REPO_URL:-https://github.com/engintalay/databaseMCP.git}"
if [ -z "${DATABASEMCP_DIR:-}" ]; then
  if [ -z "${HOME:-}" ]; then
    printf '[✗] HOME tanımlı değil; DATABASEMCP_DIR ayarlayın.\n' >&2
    exit 1
  fi
  TARGET_DIR="$HOME/databaseMCP"
else
  TARGET_DIR="$DATABASEMCP_DIR"
fi

if ! command -v git >/dev/null 2>&1; then
  printf '[✗] git bulunamadı. Önce yükleyin (örn. sudo apt-get install -y git / brew install git).\n' >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  printf '[✗] node / npm bulunamadı. Node.js 20.11+ yükleyin: https://nodejs.org\n' >&2
  exit 1
fi
printf '[*] node %s | npm %s\n' "$(node -v)" "$(npm -v)"

if [ -d "$TARGET_DIR/.git" ]; then
  printf '[*] Mevcut klon güncelleniyor: %s\n' "$TARGET_DIR"
  git -C "$TARGET_DIR" pull --ff-only
elif [ -e "$TARGET_DIR" ] && [ -n "$(ls -A "$TARGET_DIR" 2>/dev/null)" ]; then
  printf '[✗] %s var ve bir git klonu değil. DATABASEMCP_DIR ile başka dizin seçin.\n' "$TARGET_DIR" >&2
  exit 1
else
  printf '[*] Klonlanıyor: %s -> %s\n' "$REPO_URL" "$TARGET_DIR"
  git clone "$REPO_URL" "$TARGET_DIR"
fi

cd "$TARGET_DIR"
./install.sh "$@"

printf '\n[✓] Kurulum tamam: %s\n' "$TARGET_DIR"
printf '  Web arayüzü : ./web.sh start   (http://127.0.0.1:7788)\n'
printf '  MCP sunucusu: ./run.sh\n'
