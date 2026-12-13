#!/usr/bin/env bash
set -euo pipefail

echo "=== StreamVault 24/7 Custom Torrent Engine Setup ==="
if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker..."
  curl -fsSL https://get.docker.com | sh
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Installing cloudflared..."
  ARCH="$(dpkg --print-architecture || uname -m)"
  if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
    CF_BIN="cloudflared-linux-arm64"
  else
    CF_BIN="cloudflared-linux-amd64"
  fi
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/${CF_BIN}" -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi

SECRET="${1:-$(openssl rand -hex 12 2>/dev/null || echo 'streamvault_secret')}"
MAX_GB="${MAX_CACHE_GB:-50}"

docker rm -f sv-torrent >/dev/null 2>&1 || true
docker build -t streamvault-torrent-engine .
docker run -d --restart=always -p 8787:8787 \
  -e TORRENT_ENGINE_SECRET="$SECRET" \
  -e MAX_CACHE_GB="$MAX_GB" \
  --name sv-torrent streamvault-torrent-engine

echo ""
echo "Torrent Engine running in Docker on port 8787!"
echo "Admin Box 2 (TORRENT_ENGINE_SECRET): $SECRET"
echo "Starting Cloudflare HTTPS tunnel (Ctrl+C does not stop Docker, use a named tunnel or screen/tmux for permanent URL):"
exec cloudflared tunnel --url http://localhost:8787
