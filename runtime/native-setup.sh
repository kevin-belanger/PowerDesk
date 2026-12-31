#!/bin/sh
set -eu
cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
export DATA_DIR="$PWD/data"
mkdir -p "$DATA_DIR/update" "$DATA_DIR/shared" "$DATA_DIR/conversations"
chmod 700 "$DATA_DIR"
# npm dependencies are shared by the native runtime, not stored in containers.
node -e 'const fs=require("fs"),crypto=require("crypto");process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync("app/package-lock.json")).digest("hex"))' > "$DATA_DIR/update/deps.expected"
if ! cmp -s "$DATA_DIR/update/deps.expected" "$DATA_DIR/update/deps.hash" || [ ! -d app/node_modules/ws ]; then
  npm ci --prefix app --omit=dev --ignore-scripts --no-audit --no-fund
  cp "$DATA_DIR/update/deps.expected" "$DATA_DIR/update/deps.hash"
fi
node app/admin.mjs init
