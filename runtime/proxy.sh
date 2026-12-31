#!/bin/sh
# Explicit, dedicated Caddy instance; never alters another proxy or its service.
set -eu
cd "$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
admin(){ if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
label=ai.powerpilot.proxy
unit=powerpilot-proxy.service
config=/etc/powerpilot-caddy/Caddyfile
binary=/etc/powerpilot-caddy/caddy
case "${1:-}" in
  stop)
    case "$(uname -s)" in
      Linux) if [ -f "/etc/systemd/system/$unit" ]; then admin systemctl disable --now "$unit"; fi ;;
      Darwin) if [ -f "/Library/LaunchDaemons/$label.plist" ]; then admin launchctl bootout "system/$label" || true; admin rm "/Library/LaunchDaemons/$label.plist"; fi ;;
    esac
    exit ;;
  install) ;;
  *) exit 2 ;;
esac
domain=$2;port=$3
case "$domain" in ''|*[!a-zA-Z0-9.-]*) exit 2;; esac
case "$port" in ''|*[!0-9]*) exit 2;; esac
caddy=$(command -v caddy || true)
[ -n "$caddy" ] || { echo "Installe le binaire Caddy (caddyserver.com/docs/install), puis relance. Aucun proxy n’a été modifié."; exit 1; }
# A different active listener, including an existing Caddy, must not be changed.
if command -v ss >/dev/null; then
  listeners=$(ss -H -ltn '( sport = :80 or sport = :443 )')
elif command -v lsof >/dev/null; then
  listeners=$(admin lsof -nP -iTCP:80 -iTCP:443 -sTCP:LISTEN 2>/dev/null || true)
else
  listeners=''
fi
if [ -n "$listeners" ]; then echo "Les ports 80/443 sont déjà utilisés. Utilise le reverse proxy existant (sh powerpilot public $domain)."; exit 1; fi
# Only explicit installation grants the native proxy access to privileged ports.
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT HUP INT TERM
printf '{\n    admin off\n}\n%s {\n    respond /internal/* 404\n    reverse_proxy 127.0.0.1:%s\n}\n' "$domain" "$port" > "$tmp/Caddyfile"
"$caddy" validate --config "$tmp/Caddyfile" --adapter caddyfile
admin mkdir -p /etc/powerpilot-caddy /var/lib/powerpilot-caddy
admin install -m 755 "$caddy" "$binary"
admin install -m 644 "$tmp/Caddyfile" "$config"
case "$(uname -s)" in
  Linux)
    cat > "$tmp/$unit" <<CONFIG
[Unit]
Description=PowerPilot AI optional Caddy proxy
After=network-online.target
[Service]
User=$(id -un)
Group=$(id -gn)
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
StateDirectory=powerpilot-caddy
Environment=XDG_DATA_HOME=/var/lib/powerpilot-caddy
Environment=XDG_CONFIG_HOME=/var/lib/powerpilot-caddy
ExecStart=$binary run --config $config --adapter caddyfile
Restart=on-failure
[Install]
WantedBy=multi-user.target
CONFIG
    admin install -m 644 "$tmp/$unit" "/etc/systemd/system/$unit"
    admin systemctl daemon-reload
    admin systemctl enable --now "$unit"
    ;;
  Darwin)
    cat > "$tmp/$label.plist" <<CONFIG
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>$binary</string><string>run</string><string>--config</string><string>$config</string><string>--adapter</string><string>caddyfile</string></array>
<key>EnvironmentVariables</key><dict><key>XDG_DATA_HOME</key><string>/var/lib/powerpilot-caddy</string><key>XDG_CONFIG_HOME</key><string>/var/lib/powerpilot-caddy</string></dict>
<key>KeepAlive</key><true/><key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>/var/log/powerpilot-caddy.log</string>
<key>StandardErrorPath</key><string>/var/log/powerpilot-caddy.log</string>
</dict></plist>
CONFIG
    admin install -o root -g wheel -m 644 "$tmp/$label.plist" "/Library/LaunchDaemons/$label.plist"
    admin launchctl bootstrap system "/Library/LaunchDaemons/$label.plist"
    ;;
esac
echo "Proxy dédié démarré : https://$domain (DNS et certificats à vérifier)."
