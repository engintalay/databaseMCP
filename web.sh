#!/usr/bin/env bash
#
# web.sh — databaseMCP yerel web arayüzünü yönetir.
#
# Kullanım:
#   ./web.sh start     Arayüzü arka planda başlatır (varsayılan: 0.0.0.0:7788 — LAN)
#   ./web.sh stop      Arayüzü durdurur
#   ./web.sh status    Çalışıp çalışmadığını gösterir
#   ./web.sh restart   Durdurup yeniden başlatır
#   ./web.sh run       Ön planda çalıştırır (Ctrl+C ile durur)
#
# Ortam değişkenleri:
#   PORT   Varsayılan 7788
#   HOST   Varsayılan 0.0.0.0 (yerel ağdan erişim için; daraltmak için HOST=127.0.0.1)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

PORT="${PORT:-7788}"
HOST="${HOST:-0.0.0.0}"
PID_FILE="$ROOT/output/web.pid"
LOG_FILE="$ROOT/output/web.log"
ENTRY="src/web/server.mjs"

if [ -t 1 ]; then
  GREEN='\033[32m'; RED='\033[31m'; YELLOW='\033[33m'; CYAN='\033[36m'; RESET='\033[0m'
else
  GREEN=''; RED=''; YELLOW=''; CYAN=''; RESET=''
fi
ok()   { printf '%s[+]%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%s[!]%s %s\n' "$YELLOW" "$RESET" "$*"; }
err()  { printf '%s[x]%s %s\n' "$RED" "$RESET" "$*"; }

mkdir -p "$ROOT/output"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

start() {
  if is_running; then
    warn "Zaten çalışıyor (PID $(cat "$PID_FILE"))."
    return 0
  fi
  if [ ! -f "$ENTRY" ]; then
    err "Giriş dosyası yok: $ENTRY"
    exit 1
  fi
  PORT="$PORT" HOST="$HOST" nohup node "$ENTRY" >>"$LOG_FILE" 2>&1 &
  echo $! >"$PID_FILE"
  sleep 1
  if is_running; then
    ok "Web arayüzü başladı: http://$HOST:$PORT (PID $(cat "$PID_FILE"))"
    ok "Log: $LOG_FILE"
  else
    err "Başlatılamadı. Log: $LOG_FILE"
    tail -n 20 "$LOG_FILE" 2>/dev/null || true
    rm -f "$PID_FILE"
    exit 1
  fi
}

stop() {
  if ! is_running; then
    warn "Çalışmıyor."
    rm -f "$PID_FILE"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  # Java köprüsü çocuk süreçlerini de kapat (yetim kalmasın).
  pkill -P "$pid" 2>/dev/null || true
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  pkill -P "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  ok "Durduruldu (PID $pid)."
}

status() {
  if is_running; then
    ok "Çalışıyor (PID $(cat "$PID_FILE")) — http://$HOST:$PORT"
  else
    warn "Çalışmıyor."
    return 1
  fi
}

case "${1:-start}" in
  start)   start ;;
  stop)    stop ;;
  status)  status ;;
  restart) stop; start ;;
  run)     PORT="$PORT" HOST="$HOST" exec node "$ENTRY" ;;
  -h|--help|help)
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *)
    err "Bilinmeyen komut: $1"
    echo "Kullanım: $0 {start|stop|status|restart|run}"
    exit 1
    ;;
esac
