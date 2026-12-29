#!/usr/bin/env sh
set -eu

repo=https://github.com/kevin-belanger/PowerDesk.git
destination="${POWERDESK_DIR:-$HOME/PowerDesk}"

admin() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

if ! command -v git >/dev/null 2>&1; then
  echo "Installation de Git..."
  admin apt-get update
  admin apt-get install -y git
fi

if [ -d "$destination" ]; then
  origin=$(git -C "$destination" remote get-url origin 2>/dev/null || true)
  case "$origin" in
    "$repo"|https://github.com/kevin-belanger/PowerDesk|git@github.com:kevin-belanger/PowerDesk.git)
      git -C "$destination" pull --ff-only ;;
    *) echo "Le dossier $destination existe, mais ne correspond pas au dépôt PowerDesk." >&2; exit 1 ;;
  esac
else
  mkdir -p "$(dirname "$destination")"
  git clone "$repo" "$destination"
fi

sh "$destination/powerdesk" install
