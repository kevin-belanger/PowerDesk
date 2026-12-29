#!/usr/bin/env sh
set -eu
deps=/data/dependencies
hash=$(sha256sum /app/package-lock.json | cut -d' ' -f1)
if [ "$(cat "$deps/.lockhash" 2>/dev/null || true)" != "$hash" ] || [ ! -d "$deps/node_modules/ws" ]; then
  echo "Installation des dépendances PowerPilot AI..."
  mkdir -p "$deps"
  cp /app/package.json /app/package-lock.json "$deps/"
  npm ci --prefix "$deps" --cache /data/npm-cache --omit=dev --ignore-scripts --no-audit --no-fund
  printf '%s\n' "$hash" > "$deps/.lockhash"
fi
mkdir -p /data/shared /data/shared-control
node /app/host-share.mjs
node /app/admin.mjs init
