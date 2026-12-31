#!/bin/sh
set -eu
uid="${POWERPILOT_UID:-1000}"
gid="${POWERPILOT_GID:-1000}"
# Image Alpine officielle ; l'installation se fait au démarrage pour rester
# compatible avec l'updater 0.5.x qui ne construit pas d'images.
if ! command -v sshd >/dev/null || ! command -v setfacl >/dev/null; then
  apk add --no-cache openssh-server openssh-keygen acl
fi
group=$(awk -F: -v gid="$gid" '$3==gid{print $1;exit}' /etc/group)
if [ -z "$group" ]; then addgroup -g "$gid" powerpilot-share; group=powerpilot-share; fi
if ! id powerpilot-share >/dev/null 2>&1; then
  adduser -D -H -u "$uid" -G "$group" -s /bin/sh powerpilot-share
  # Un compte non verrouillé est nécessaire à OpenSSH même avec clé seule.
  printf 'powerpilot-share:%s\n' "$(head -c 32 /dev/urandom | base64)" | chpasswd
fi
mkdir -p /run/sshd /control /keys /srv/shared
chown root:root /srv
chmod 755 /srv
chown "$uid:$gid" /srv/shared /control
chmod 2775 /srv/shared
chmod 700 /control
# Les fichiers créés par root dans les conteneurs héritent de droits d'écriture
# pour l'utilisateur du service (sauf permissions explicitement restrictives).
setfacl -m "u:$uid:rwx,d:u:$uid:rwx,d:g::rwx,d:o::rx" /srv/shared || echo "ACL facultatives indisponibles sur ce montage."
[ -f /keys/host_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f /keys/host_ed25519
cp /keys/host_ed25519.pub /control/host.pub.tmp
chown "$uid:$gid" /control/host.pub.tmp
mv /control/host.pub.tmp /control/host.pub
cat > /tmp/sshd_config <<CONFIG
Port 22
HostKey /keys/host_ed25519
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PermitRootLogin no
PubkeyAuthentication yes
AllowUsers powerpilot-share
AuthorizedKeysFile /control/authorized_keys
ChrootDirectory /srv
ForceCommand internal-sftp -d /shared -u 0002
DisableForwarding yes
PermitTTY no
Subsystem sftp internal-sftp
CONFIG
exec /usr/sbin/sshd -D -e -f /tmp/sshd_config
