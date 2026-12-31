#!/usr/bin/env sh
set -eu

repo=https://github.com/kevin-belanger/PowerPilot-AI.git
legacy_repo=https://github.com/kevin-belanger/PowerDesk.git
destination="${POWERPILOT_DIR:-$HOME/PowerPilotAI}"

admin() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

if ! command -v git >/dev/null 2>&1; then
  case "$(uname -s)" in
    Linux) admin apt-get update; admin apt-get install -y git curl ca-certificates ;;
    Darwin) echo "Installe les outils Xcode : xcode-select --install, puis relance ce script."; exit 1 ;;
    *) echo "Système non pris en charge."; exit 1 ;;
  esac
fi

if [ -d "$destination" ]; then
  origin=$(git -C "$destination" remote get-url origin 2>/dev/null || true)
  case "$origin" in
    "$repo"|"$legacy_repo"|https://github.com/kevin-belanger/PowerDesk|git@github.com:kevin-belanger/PowerDesk.git|https://github.com/kevin-belanger/PowerPilot-AI|git@github.com:kevin-belanger/PowerPilot-AI.git)
      git -C "$destination" pull --ff-only ;;
    *) echo "Le dossier $destination existe, mais ne correspond pas au dépôt PowerPilot AI." >&2; exit 1 ;;
  esac
else
  mkdir -p "$(dirname "$destination")"
  # L'ancienne adresse reste disponible pendant le renommage GitHub.
  if ! git ls-remote --exit-code "$repo" refs/heads/main >/dev/null 2>&1; then
    repo="$legacy_repo"
  fi
  git clone "$repo" "$destination"
fi

sh "$destination/powerpilot" install
