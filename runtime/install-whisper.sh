#!/bin/sh
set -eu
cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
export PATH="$PWD/data/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if command -v whisper-server >/dev/null; then echo "Whisper natif est disponible."; exit 0; fi
case "$(uname -s)" in
  Darwin)
    if ! command -v cmake >/dev/null; then
      command -v brew >/dev/null || { echo "Installe les outils Xcode (xcode-select --install) et CMake (brew install cmake), puis relance."; exit 1; }
      brew install cmake
    fi
    xcode-select -p >/dev/null || { echo "Installe les outils Xcode : xcode-select --install"; exit 1; }
    ;;
  Linux)
    if ! command -v cmake >/dev/null || ! command -v c++ >/dev/null; then
      sudo apt-get update && sudo apt-get install -y cmake build-essential
    fi
    ;;
esac
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT HUP INT TERM
git clone --depth 1 --branch v1.8.2 https://github.com/ggml-org/whisper.cpp.git "$tmp/source"
cmake -S "$tmp/source" -B "$tmp/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_METAL_EMBED_LIBRARY=ON -DWHISPER_BUILD_EXAMPLES=ON -DWHISPER_BUILD_SERVER=ON
cmake --build "$tmp/build" --target whisper-server --parallel 2
mkdir -p data/bin
cp "$tmp/build/bin/whisper-server" data/bin/whisper-server
echo "Whisper natif installé. Sélectionne Whisper local dans les réglages."
