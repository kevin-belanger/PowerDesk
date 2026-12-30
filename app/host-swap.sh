#!/bin/sh
# This script runs on the actual Linux host over its configured SSH connection.
set -eu
export LC_ALL=C
PATH=/usr/sbin:/usr/bin:/sbin:/bin
dir=/var/lib/powerpilot-ai-swap
a="$dir/swap-a"
b="$dir/swap-b"
swaps=/proc/swaps
meminfo=/proc/meminfo
fstab=/etc/fstab
lock=/run/lock/powerpilot-ai-swap.lock
required_uid=0
fail(){ printf '%s\n' "$*" >&2; exit 1; }
mem(){ awk -v k="$1:" '$1==k{print $2;exit}' "$meminfo"; }
active_name(){
    exact=$(awk -v p="$1" 'NR>1&&$1==p{print $1;exit}' "$swaps")
    if [ -n "$exact" ]; then printf '%s\n' "$exact"; return; fi
    case "$1" in
        /dev/*)
            canonical=$(readlink -f -- "$1" 2>/dev/null || printf '%s' "$1")
            awk 'NR>1&&$1~/^\/dev\//{print $1}' "$swaps" | while IFS= read -r name; do
                if [ "$(readlink -f -- "$name" 2>/dev/null || printf '%s' "$name")" = "$canonical" ]; then printf '%s\n' "$name"; break; fi
            done ;;
    esac
}
active(){ [ -n "$(active_name "$1")" ]; }
used(){ awk -v p="$(active_name "$1")" 'NR>1&&$1==p{print $4;found=1} END{if(!found)print 0}' "$swaps"; }
activate(){ swapon "$@" && { for target do :; done; active "$target"; }; }
deactivate(){ swapoff -- "$1" && ! active "$1"; }
# Keep some headroom, and never force swapoff. The kernel also rejects an unsafe swapoff.
can_stop(){
    amount=$(used "$1")
    [ "$amount" -eq 0 ] || { available=$(mem MemAvailable); [ "${available:-0}" -ge "$((amount+262144))" ]; }
}
configured(){
    awk -v a="$a" -v b="$b" '$1==a||$1==b{print $1}' "$fstab"
}
# Resolve the normal fstab source formats without using any value as a shell command.
resolve_source(){
    spec="$1"
    case "$spec" in *\\*|*[[:space:]]*) return 1 ;; esac
    case "$spec" in
        UUID=*|LABEL=*|PARTUUID=*|PARTLABEL=*) path=$(findfs "$spec" 2>/dev/null) || return 1 ;;
        /*) path="$spec" ;;
        *) return 1 ;;
    esac
    case "$path" in /*) ;; *) return 1 ;; esac
    readlink -f -- "$path" 2>/dev/null || printf '%s\n' "$path"
}
fstab_rows(){
    awk '$1!~/^#/&&$3=="swap"{printf "%s\t%s\n",$1,$4}' "$fstab"
}
reload_systemd(){
    if command -v systemctl >/dev/null 2>&1; then systemctl daemon-reload >/dev/null 2>&1 || true; fi
}
# Only rewrite one known swap entry; preserve all other fstab entries.
edit_boot(){
    source="$1"; enable="$2"
    temp=$(mktemp "$(dirname "$fstab")/.powerpilot-swap.XXXXXX")
    if ! cp -p -- "$fstab" "$temp"; then rm -f -- "$temp"; fail "Copie de /etc/fstab impossible."; fi
    if ! awk -v p="$source" -v enable="$enable" 'BEGIN{OFS="\t"}
        $1==p&&$3=="swap"{
            found=1
            if(enable=="remove") next
            n=split($4,parts,","); opts=""
            for(i=1;i<=n;i++)if(parts[i]!="noauto"&&parts[i]!="auto"&&parts[i]!="")opts=(opts==""?parts[i]:opts "," parts[i])
            if(opts=="")opts="sw"
            if(enable=="0")opts=opts ",noauto"
            $4=opts
        }
        {print}
        END{if(!found&&enable=="1")print p,"none","swap","sw,nofail","0","0"}
    ' "$fstab" > "$temp"; then rm -f -- "$temp"; fail "Modification de /etc/fstab impossible."; fi
    if ! mv -f -- "$temp" "$fstab"; then rm -f -- "$temp"; fail "Enregistrement de /etc/fstab impossible."; fi
    reload_systemd
}
disk_path(){
    if [ -d "$dir" ]; then printf '%s\n' "$dir"; else dirname "$dir"; fi
}
status(){
    [ -r "$swaps" ] && [ -r "$meminfo" ] && [ -r "$fstab" ] || fail "Informations swap de l'hôte indisponibles."
    printf 'memory\t%s\t%s\t%s\t%s\n' "$(mem MemTotal)" "$(mem MemAvailable)" "$(mem SwapTotal)" "$(mem SwapFree)"
    dp=$(disk_path)
    blocks=$(stat -f -c '%a %S' "$dp" 2>/dev/null || printf '0 0')
    set -- $blocks
    printf 'disk\t%s\t%s\n' "$(($1*$2/1024))" "$(stat -f -c '%T' "$dp" 2>/dev/null || printf unknown)"
    if [ "$(id -u)" = "$required_uid" ] || sudo -n true >/dev/null 2>&1; then printf 'manage\t1\n'; else printf 'manage\t0\n'; fi
    awk 'NR>1{printf "swap\t%s\t%s\t%s\t%s\t%s\n",$1,$2,$3,$4,$5}' "$swaps"
    configured | while IFS= read -r path; do printf 'persistent\t%s\n' "$path"; done
    fstab_rows | while IFS="$(printf '\t')" read -r spec opts; do
        resolved=$(resolve_source "$spec" || true)
        kind=unknown
        if [ -n "$resolved" ]; then
            if [ -b "$resolved" ]; then kind=partition; elif [ -f "$resolved" ] || [ "$spec" = "$a" ] || [ "$spec" = "$b" ]; then kind=file; fi
        fi
        kib=
        if [ "$kind" = file ] && [ -f "$resolved" ]; then kib=$(($(stat -c '%s' "$resolved")/1024)); fi
        printf 'fstab\t%s\t%s\t%s\t%s\t%s\n' "$spec" "$resolved" "$opts" "$kind" "$kib"
    done

}
if [ "${1:-}" = status ]; then status; exit; fi
action="${1:-}"
[ "$(id -u)" = "$required_uid" ] || fail "Droits administrateur requis."
case "$action" in apply|active|boot|resize|remove) ;; *) fail "Action swap inconnue." ;; esac
for cmd in flock swapon swapoff mkswap dd stat awk mktemp; do command -v "$cmd" >/dev/null || fail "Commande requise absente : $cmd"; done
[ -f "$fstab" ] && [ ! -L "$fstab" ] || fail "Le fichier /etc/fstab n'est pas un fichier normal."
umask 077
# Separate host operations even if PowerPilot was restarted.
exec 9>"$lock"
flock -n 9 || fail "Une autre modification de la swap est en cours."
# Operate on an existing real host swap source, independently of PowerPilot files.
if [ "$action" != apply ]; then
    source="${2:-}"; value="${3:-}"
    [ -n "$source" ] || fail "Source swap requise."
    count=$(awk -v p="$source" '$1==p&&$3=="swap"{n++} END{print n+0}' "$fstab")
    [ "$count" -le 1 ] || fail "Entrées swap dupliquées dans /etc/fstab."
    path=$(resolve_source "$source") || fail "Source swap introuvable ou format complexe non pris en charge."
    # The request must name a recorded fstab source or a currently active host swap.
    if [ "$count" -eq 0 ] && ! active "$source"; then fail "Cette source ne correspond à aucune swap déclarée ou active."; fi
    if active "$path"; then is_active=1; elif active "$source"; then path="$source"; is_active=1; else is_active=0; fi
    opts=$(awk -v p="$source" '$1==p&&$3=="swap"{print $4;exit}' "$fstab")
    if [ "$action" = active ]; then
        case "$value" in
            1) if [ "$is_active" -eq 0 ]; then activate -o "${opts:-sw}" -- "$path" || fail "Activation de la swap refusée."; fi ;;
            0) if [ "$is_active" -eq 1 ]; then can_stop "$path" || fail "RAM disponible insuffisante pour désactiver cette swap."; deactivate "$path" || fail "Désactivation de la swap refusée."; fi ;;
            *) fail "État swap invalide." ;;
        esac
        printf 'ok\n'; exit
    fi
    if [ "$action" = boot ]; then
        case "$value" in 0|1) ;; *) fail "État de démarrage invalide." ;; esac
        if [ "$count" -eq 0 ]; then
            [ "$value" != 0 ] || { printf 'ok\n'; exit; }
            case "$path" in /dev/zram*) fail "ZRAM est administré par son service système, pas par /etc/fstab." ;; esac
            [ -f "$path" ] || [ -b "$path" ] || fail "Source de swap invalide."
            source="$path"
            if [ -b "$path" ]; then
                uuid=$(blkid -s UUID -o value "$path" 2>/dev/null || true)
                [ -z "$uuid" ] || source="UUID=$uuid"
            fi
            # Do not create an alias if the same device already has a known boot entry.
            if fstab_rows | while IFS="$(printf '\t')" read -r spec _opts; do
                candidate=$(resolve_source "$spec" || true)
                if [ "$candidate" = "$path" ]; then printf '%s\n' "$spec"; fi
            done | grep -q .; then fail "Cette swap possède déjà une entrée /etc/fstab. Utilise cette entrée."; fi
        fi
        edit_boot "$source" "$value"; printf 'ok\n'; exit
    fi

    # Resize or remove existing swap FILES only. Never format a partition
    # or remove an unrelated file, even when fstab happens to refer to it.
    [ -f "$path" ] && [ ! -L "$path" ] && [ "$(stat -c '%u:%a:%h' "$path")" = "$required_uid:600:1" ] || fail "Seuls les fichiers swap réguliers appartenant à root (0600) sont modifiables."
    [ "$(blkid -p -s TYPE -o value "$path" 2>/dev/null || true)" = swap ] || fail "Signature de fichier swap invalide."
    parent=$(dirname "$path")
    [ "$(stat -c '%u' "$parent")" = "$required_uid" ] || fail "Le dossier du fichier swap doit appartenir à root."
    mode=$(stat -c '%a' "$parent")
    [ "$((0$mode & 0022))" -eq 0 ] || fail "Le dossier du fichier swap ne doit pas être modifiable par les autres utilisateurs."
    # A second fstab alias of the same file would make removal/resize ambiguous.
    aliases=$(fstab_rows | while IFS="$(printf '\t')" read -r spec _opts; do
        if [ "$(resolve_source "$spec" || true)" = "$path" ]; then printf '%s\n' "$spec"; fi
    done)
    case "$aliases" in ''|"$source") ;; *) fail "Utilise l'entrée /etc/fstab correspondant à ce fichier swap." ;; esac
    if [ "$is_active" -eq 1 ]; then can_stop "$path" || fail "RAM disponible insuffisante pour déplacer la swap utilisée."; fi
    if [ "$action" = remove ]; then
        if [ "$is_active" -eq 1 ]; then deactivate "$path" || fail "Désactivation de la swap refusée."; fi
        # Only delete once the file is no longer in use or configured at boot.
        if [ "$count" -gt 0 ]; then edit_boot "$source" remove; fi
        if ! active "$path"; then rm -- "$path" || fail "Impossible de supprimer le fichier swap."; else fail "La swap est encore active."; fi
        printf 'ok\n'; exit
    fi

    size="$value"
    case "$size" in ''|*[!0-9]*) fail "Taille de swap invalide." ;; esac
    [ "$size" -gt 0 ] && [ "$size" -le 65536 ] && [ "$((size%512))" -eq 0 ] || fail "Taille invalide."
    bytes=$((size*1048576))
    if [ "$(stat -c '%s' "$path")" -eq "$bytes" ]; then printf 'ok\n'; exit; fi
    case "$(stat -f -c '%T' "$parent")" in ext2/ext3|ext4|xfs) ;; *) fail "Redimensionnement de swap sur ext4/XFS seulement." ;; esac
    blocks=$(stat -f -c '%a %S' "$parent"); set -- $blocks
    [ "$(($1*$2))" -ge "$((bytes+268435456))" ] || fail "Espace disque insuffisant pour le remplacement et une réserve de 256 Mio."
    replacement=$(mktemp "$parent/.powerpilot-swap-new.XXXXXX")
    backup=$(mktemp "$parent/.powerpilot-swap-old.XXXXXX")
    rm -- "$backup"
    moved_old=0
    deactivated=0
    completed=0
    resize_cleanup(){
        rc=$?
        trap - EXIT HUP INT TERM
        set +e
        if [ -e "$backup" ]; then moved_old=1; fi
        if [ "$completed" -eq 0 ]; then
            if [ "$moved_old" -eq 1 ] && active "$path"; then
                if can_stop "$path"; then deactivate "$path" >/dev/null 2>&1; fi
            fi
            if [ "$moved_old" -eq 1 ]; then
                if ! active "$path"; then
                    if [ "$backup" -ef "$path" ]; then rm -- "$backup" && moved_old=0
                    else mv -f -- "$backup" "$path" && moved_old=0; fi
                else
                    printf '%s\n' "Le remplacement est actif ; ancien fichier préservé : $backup" >&2
                fi
            fi
            if [ "$deactivated" -eq 1 ] && [ "$moved_old" -eq 0 ] && ! active "$path"; then
                activate -o "${opts:-sw}" -- "$path" >/dev/null 2>&1 || printf '%s\n' "Impossible de réactiver la swap précédente." >&2
            fi
        fi
        rm -f -- "$replacement"
        if [ "$moved_old" -eq 0 ] || [ "$completed" -eq 1 ]; then rm -f -- "$backup"; fi
        exit "$rc"
    }
    trap resize_cleanup EXIT
    trap 'exit 1' HUP INT TERM
    dd if=/dev/zero of="$replacement" bs=1M count="$size" conv=fsync status=none || fail "Allocation du fichier swap impossible."
    chmod 600 "$replacement"
    mkswap "$replacement" >/dev/null || fail "Initialisation du fichier impossible."
    if [ "$is_active" -eq 1 ]; then
        can_stop "$path" || fail "RAM disponible insuffisante."
        deactivated=1
        deactivate "$path" || fail "Désactivation de la swap refusée."
    fi
    # Preserve an inode at the original pathname until the atomic replacement.
    # The files are on the same filesystem, and swapoff already succeeded.
    ln -- "$path" "$backup"
    moved_old=1
    mv -f -- "$replacement" "$path"
    if [ "$is_active" -eq 1 ]; then activate -o "${opts:-sw}" -- "$path" || fail "Le nouveau fichier swap n'a pas pu être activé."; fi
    completed=1
    printf 'ok\n'; exit
fi

[ "$#" -eq 2 ] || fail "Taille requise."
size="$2"
case "$size" in ''|*[!0-9]*) fail "Taille de swap invalide." ;; esac
[ "$size" -le 65536 ] && [ "$((size%512))" -eq 0 ] || fail "Taille de swap invalide."


[ ! -L "$dir" ] || fail "Le dossier de swap réservé est un lien symbolique."
if [ -e "$dir" ]; then
    [ -d "$dir" ] && [ "$(stat -c '%u:%a' "$dir")" = "$required_uid:700" ] || fail "Dossier de swap réservé incompatible."
elif [ "$size" -gt 0 ]; then
    mkdir -m 700 "$dir"
fi
for path in "$a" "$b"; do
    [ ! -L "$path" ] || fail "Un fichier de swap réservé est un lien symbolique."
    if [ -e "$path" ]; then
        [ -f "$path" ] && [ "$(stat -c '%u:%a:%h' "$path")" = "$required_uid:600:1" ] || fail "Fichier de swap réservé incompatible : $path"
    fi
done
if ! awk -v a="$a" -v b="$b" '($1==a||$1==b)&&$3!="swap"{exit 1}' "$fstab"; then fail "Une entrée réservée dans /etc/fstab n'est pas de type swap."; fi
old=
for path in "$a" "$b"; do
    if active "$path"; then
        [ -z "$old" ] || fail "Deux fichiers PowerPilot actifs : vérifie la swap dans le terminal avant de modifier."
        old="$path"
    fi
done
saved=$(configured)
case "$saved" in
    ''|"$a"|"$b") ;;
    *) fail "Plusieurs entrées PowerPilot dans /etc/fstab : vérifie la configuration dans le terminal." ;;
esac
if [ -n "$old" ] && [ -n "$saved" ] && [ "$old" != "$saved" ]; then fail "Swap active et configuration de démarrage différentes : vérifie dans le terminal."; fi
if [ -n "$old" ] && [ ! -f "$old" ]; then fail "Fichier de swap actif introuvable."; fi

new=
fresh=
tmp=
committed=0
old_disabled=0
committing=0
cleanup(){
    rc=$?
    trap - EXIT HUP INT TERM
    set +e
    [ -z "$tmp" ] || rm -f -- "$tmp"
    if [ "$committing" -eq 1 ] && [ "$(configured)" = "$new" ]; then committed=1; fi
    if [ "$committed" -eq 0 ]; then
        restored=1
        if [ "$old_disabled" -eq 1 ] && ! active "$old"; then
            activate -- "$old" >/dev/null 2>&1 || { restored=0; printf '%s\n' "Impossible de réactiver l'ancien fichier ; vérifie la swap." >&2; }
        fi
        if [ -n "$fresh" ]; then
            if active "$fresh"; then
                if [ "$restored" -eq 1 ] && can_stop "$fresh"; then deactivate "$fresh" >/dev/null 2>&1 || true; fi
            fi
            if ! active "$fresh"; then rm -f -- "$fresh"; else printf '%s\n' "Le nouveau fichier est toujours actif ; vérifie la swap avant de réessayer." >&2; fi
        fi
    fi
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

bytes=$((size*1048576))
if [ "$size" -eq 0 ] && [ -z "$old" ] && [ -z "$saved" ] && [ ! -e "$a" ] && [ ! -e "$b" ]; then printf 'ok\n'; exit; fi
if [ "$size" -gt 0 ]; then
    if [ -n "$old" ] && [ "$(stat -c '%s' "$old")" -eq "$bytes" ]; then
        new="$old" # Same size: ensure it persists without cycling live swap.
    else
        if [ -n "$old" ]; then can_stop "$old" || fail "RAM disponible insuffisante pour déplacer la swap utilisée. Arrête des applications ou conteneurs, puis réessaie."; fi
        case "$(stat -f -c '%T' "$dir")" in
            ext2/ext3|ext4|xfs) ;;
            *) fail "Création de fichier swap non prise en charge sur ce système de fichiers (ext4 ou XFS requis)." ;;
        esac
        # Leave the existing file and fstab intact until the new file is live.
        if [ "$old" = "$a" ] || [ "$saved" = "$a" ]; then new="$b"; else new="$a"; fi
        active "$new" && fail "Le fichier de remplacement est déjà actif."
        [ "$new" != "$saved" ] || fail "Le fichier de remplacement est configuré au démarrage."
        rm -f -- "$new" # An unused, reserved slot from an interrupted operation.
        blocks=$(stat -f -c '%a %S' "$dir")
        set -- $blocks
        [ "$(($1*$2))" -ge "$((bytes+268435456))" ] || fail "Espace disque insuffisant (taille demandée + réserve de 256 Mio)."
        fresh="$new"
        dd if=/dev/zero of="$new" bs=1M count="$size" conv=fsync status=none || fail "Allocation du fichier swap impossible."
        chmod 600 "$new"
        mkswap "$new" >/dev/null || fail "Initialisation de la swap impossible."
        activate -- "$new" || fail "Activation du fichier swap impossible."
    fi
fi
# Prepare a replacement fstab in the same directory. Preserve other entries/permissions.
fstab_hash=$(sha256sum "$fstab")
tmp=$(mktemp "$(dirname "$fstab")/.powerpilot-swap.XXXXXX")
cp -p -- "$fstab" "$tmp"
awk -v a="$a" -v b="$b" '$1!=a&&$1!=b{print}' "$fstab" > "$tmp"
if [ -n "$new" ]; then printf '%s none swap sw,nofail 0 0\n' "$new" >> "$tmp"; fi
if [ -n "$old" ] && [ "$old" != "$new" ]; then
    can_stop "$old" || fail "RAM disponible insuffisante pour désactiver la swap utilisée."
    # Set the rollback flag before asking the kernel to deactivate it.
    old_disabled=1
    deactivate "$old" || fail "Désactivation refusée par le noyau. La configuration précédente est conservée."
fi
[ "$(sha256sum "$fstab")" = "$fstab_hash" ] || fail "/etc/fstab a changé pendant l’opération."
committing=1
mv -f -- "$tmp" "$fstab"
tmp=
committed=1
for path in "$a" "$b"; do
    if [ "$path" != "$new" ] && ! active "$path"; then rm -f -- "$path"; fi
done
reload_systemd
printf 'ok\n'
