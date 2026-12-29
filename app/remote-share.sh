#!/bin/sh
# Exécuté par le compte SSH avec root ou sudo -n. Aucun mot de passe sudo stocké.
set -eu
action=$1
id=$2
dir="/etc/powerpilot-share/$id"
marker="# PowerPilot $id"
mount=/etc/systemd/system/shared.mount
auto=/etc/systemd/system/shared.automount
owns() { grep -Fqx "$marker" "$1" 2>/dev/null; }
case "$action" in
  prepare)
    command -v systemctl >/dev/null && [ -d /run/systemd/system ] || { echo "Linux avec systemd requis" >&2; exit 1; }
    for unit in "$mount" "$auto"; do
      if [ -e "$unit" ] && ! owns "$unit"; then echo "/shared est déjà géré par un autre montage" >&2; exit 1; fi
    done
    if ! owns "$mount"; then
      if mountpoint -q /shared || [ -L /shared ] || { [ -d /shared ] && [ -n "$(ls -A /shared)" ]; }; then
        echo "/shared est déjà utilisé ; libère ce chemin avant de continuer" >&2; exit 1
      fi
    fi
    if ! command -v sshfs >/dev/null; then
      if command -v apt-get >/dev/null; then
        apt-get update >&2
        DEBIAN_FRONTEND=noninteractive apt-get install -y sshfs >&2
      elif command -v dnf >/dev/null; then dnf install -y fuse-sshfs >&2
      else echo "Installe sshfs sur cette distribution" >&2; exit 1; fi
    fi
    umask 077
    mkdir -p "$dir"
    chmod 700 "$dir"
    [ -f "$dir/key" ] || ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
    awk '{print $1" "$2}' "$dir/key.pub"
    ;;
  mount)
    host=$3; port=$4; key=$5
    case "$host" in *:*) address="[$host]";; *) address="$host";; esac
    if [ "$port" = 22 ]; then known="$host"; else known="[$host]:$port"; fi
    for unit in "$mount" "$auto"; do
      if [ -e "$unit" ] && ! owns "$unit"; then echo "Montage existant non géré par PowerPilot" >&2; exit 1; fi
    done
    if owns "$mount"; then
      systemctl stop shared.automount shared.mount
    elif mountpoint -q /shared || [ -L /shared ] || { [ -d /shared ] && [ -n "$(ls -A /shared)" ]; }; then
      echo "/shared est déjà utilisé" >&2; exit 1
    fi
    mkdir -p /shared
    printf '%s %s\n' "$known" "$key" > "$dir/known_hosts"
    chmod 600 "$dir/known_hosts"
    uid=${SUDO_UID:-0}; gid=${SUDO_GID:-0}
    cat > "$mount" <<UNIT
$marker
[Unit]
Description=PowerPilot AI - Fichiers partages
Wants=network-online.target
After=network-online.target
[Mount]
What=powerpilot-share@$address:/shared
Where=/shared
Type=fuse.sshfs
Options=port=$port,IdentityFile=$dir/key,UserKnownHostsFile=$dir/known_hosts,StrictHostKeyChecking=yes,BatchMode=yes,reconnect,ServerAliveInterval=15,ServerAliveCountMax=3,allow_other,default_permissions,uid=$uid,gid=$gid,umask=0002
TimeoutSec=30
UNIT
    cat > "$auto" <<UNIT
$marker
[Unit]
Description=Montage automatique PowerPilot AI
[Automount]
Where=/shared
[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable --now shared.automount >&2
    systemctl start shared.mount >&2
    systemctl is-active --quiet shared.mount
    ;;
  check)
    if owns "$mount" && systemctl is-active --quiet shared.mount; then echo mounted; else echo inactive; fi
    ;;
  unmount)
    if owns "$auto"; then
      systemctl disable --now shared.automount >&2
      rm -f "$auto"
    fi
    if owns "$mount"; then
      systemctl stop shared.mount >&2
      rm -f "$mount"
    fi
    systemctl daemon-reload
    rm -rf "$dir"
    ;;
  *) exit 1;;
esac
