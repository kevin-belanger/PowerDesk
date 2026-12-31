#!/bin/sh
# Use an installed Node 24+, or install the official Node binary into PowerPilot's data.
set -eu
cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
export PATH="$PWD/data/toolchain/bin:$PATH"
if command -v node >/dev/null && command -v npm >/dev/null && node -e 'process.exit(+process.versions.node.split(".")[0]>=24?0:1)'; then exit 0; fi
case "$(uname -s)" in Linux) os=linux;; Darwin) os=darwin;; *) echo "Système non pris en charge." >&2; exit 1;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64;; arm64|aarch64) arch=arm64;; *) echo "Architecture non prise en charge." >&2; exit 1;; esac
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT HUP INT TERM
base=https://nodejs.org/dist/latest-v24.x
curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
file=$(awk -v suffix="-$os-$arch.tar.gz" '$2 ~ suffix"$" {print $2;exit}' "$tmp/SHASUMS256.txt")
[ -n "$file" ] || { echo "Binaire Node introuvable." >&2; exit 1; }
curl -fsSL "$base/$file" -o "$tmp/$file"
(cd "$tmp"; if [ "$os" = linux ]; then grep "  $file\$" SHASUMS256.txt | sha256sum -c -; else grep "  $file\$" SHASUMS256.txt | shasum -a 256 -c -; fi)
mkdir -p data/toolchain
tar -xzf "$tmp/$file" -C data/toolchain --strip-components=1
