#!/usr/bin/env bash
# Descarga Chromium de Playwright y, si faltan librerías del sistema y no hay sudo,
# las extrae localmente en .chromium-libs/ (el bot las usa vía LD_LIBRARY_PATH).
set -euo pipefail
cd "$(dirname "$0")/.."

npx playwright install chromium

if sudo -n true 2>/dev/null; then
  sudo npx playwright install-deps chromium
  exit 0
fi

BIN=$(ls -d ~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell | tail -1)
MISSING=$(ldd "$BIN" | awk '/not found/{print $1}')
if [ -z "$MISSING" ]; then
  echo "Chromium tiene todas sus librerías."
  exit 0
fi

echo "Faltan: $MISSING -> extrayendo localmente (sin sudo)"
mkdir -p .chromium-libs/debs .chromium-libs/root
PKGS=""
for lib in $MISSING; do
  case "$lib" in
    libnspr4*) PKGS="$PKGS libnspr4" ;;
    libnss3*|libnssutil3*|libsmime3*) PKGS="$PKGS libnss3" ;;
    libasound*) PKGS="$PKGS libasound2t64" ;;
    *) echo "  (sin mapeo para $lib, instálala manualmente)" ;;
  esac
done
PKGS=$(echo $PKGS | tr ' ' '\n' | sort -u | tr '\n' ' ')
(cd .chromium-libs/debs && apt-get download $PKGS)
for d in .chromium-libs/debs/*.deb; do dpkg-deb -x "$d" .chromium-libs/root; done
echo "Listo. Librerías en .chromium-libs/root/usr/lib/x86_64-linux-gnu"
