#!/usr/bin/env sh
set -eu
repo="${POWERPILOT_REPO:-/repo}"
state="${POWERPILOT_STATE:-/data/update}"
interval="${POWERPILOT_CHECK_INTERVAL:-120}"
timeout_seconds="${POWERPILOT_HEALTH_TIMEOUT:-30}"
export GIT_TERMINAL_PROMPT=0
cd "$repo"
# Le serveur crée ce dossier avec les permissions de son utilisateur.
while [ ! -d "$state" ]; do sleep 1; done
atomic() { printf '%s\n' "$2" > "$state/.$1.$$"; mv -f "$state/.$1.$$" "$state/$1"; }
current=''; latest=''; available_version=''
status() {
  # Format fixe, six lignes ; aucune commande ou donnée arbitraire interprétée.
  printf '%s\n%s\n%s\n%s\n%s\n%s\n' "$1" "$current" "$latest" "$available_version" "$2" "$(date +%s)" > "$state/.status.$$"
  mv -f "$state/.status.$$" "$state/status"
}
git_run() { git -c core.hooksPath=/dev/null "$@"; }
allowed_origin() {
  case "$(git_run remote get-url origin 2>/dev/null || true)" in
    https://github.com/kevin-belanger/PowerDesk.git|https://github.com/kevin-belanger/PowerDesk|https://github.com/kevin-belanger/PowerPilot-AI.git|https://github.com/kevin-belanger/PowerPilot-AI) return 0 ;;
    # Un dépôt de test local est permis seulement hors du conteneur, sur demande explicite.
    *) [ "${POWERPILOT_TEST_LOCAL_ORIGIN:-0}" = 1 ] ;;
  esac
}
check() {
  current=$(git_run rev-parse HEAD 2>/dev/null || true)
  latest=''; available_version=''
  status checking 'Vérification du dépôt Git…'
  if ! allowed_origin; then status error 'Origine Git non reconnue. Vérifie le dépôt depuis le terminal.'; return 1; fi
  if [ "$(git_run branch --show-current)" != main ]; then status manual 'La mise à jour Web requiert la branche main.'; return 1; fi
  if ! timeout 30 git -c core.hooksPath=/dev/null fetch --quiet origin refs/heads/main:refs/remotes/origin/main; then
    status error 'Impossible de joindre GitHub. Réessaie plus tard.'; return 1
  fi
  latest=$(git_run rev-parse refs/remotes/origin/main)
  available_version=$(git_run show "$latest:app/VERSION" 2>/dev/null | tr -d '\r\n' | cut -c1-30 || true)
  if [ "$current" = "$latest" ]; then status current 'PowerPilot AI est à jour.'; return 0; fi
  if ! git_run merge-base --is-ancestor "$current" "$latest"; then status manual 'Historique Git divergent. Intervention manuelle nécessaire.'; return 1; fi
  if [ -n "$(git_run status --porcelain --untracked-files=no)" ]; then status manual 'Modifications locales détectées. La mise à jour Web est bloquée.'; return 1; fi
  # Les images, le lanceur et le service de mise à jour exigent Compose.
  paths=$(git_run diff --name-only "$current" "$latest")
  for path in $paths; do
    case "$path" in app/package.json|app/package-lock.json)
      status manual 'Les dépendances changent. Lance sh powerpilot update.'; return 1 ;;
      app/*|README.md|tests/*|.gitignore) ;; *)
      status manual 'Cette version modifie le déploiement. Lance sh powerpilot update.'; return 1 ;;
    esac
  done
  status available 'Nouvelle version disponible.'
}
wait_for_app() {
  target=$1
  tries=0
  while [ "$tries" -lt "$timeout_seconds" ]; do
    [ "$(cat "$state/active" 2>/dev/null || true)" = "$target" ] && return 0
    sleep 1; tries=$((tries + 1))
  done
  return 1
}
apply() {
  expected=$1
  check || return 0
  if [ "$current" = "$latest" ]; then return 0; fi
  if [ "$expected" != "$latest" ]; then status available 'Une nouvelle version est arrivée. Confirme à nouveau.'; return 0; fi
  old=$current
  status applying 'Téléchargement et installation…'
  if ! git_run merge --ff-only "$latest"; then status error 'La mise à jour Git a échoué. Vérifie le terminal.'; return 0; fi
  # La preuve de démarrage est invalidée avant de demander un redémarrage.
  rm -f "$state/active"
  echo "Demande de redémarrage du serveur Web : $latest"
  atomic reload "$latest"
  if wait_for_app "$latest"; then
    current=$latest
    status current 'Mise à jour installée. PowerPilot AI a redémarré.'
    return 0
  fi
  status rollback 'Le serveur ne répond pas. Retour à la version précédente…'
  if [ "$(git_run rev-parse HEAD)" = "$latest" ] && [ -z "$(git_run status --porcelain --untracked-files=no)" ] && git_run reset --keep "$old"; then
    rm -f "$state/active"
    echo "Demande de restauration du serveur Web : $old"
    atomic reload "$old"
    current=$old
    if wait_for_app "$old"; then status error 'La mise à jour a échoué. La version précédente est restaurée.'; return 0; fi
  fi
  status error 'La restauration automatique a échoué. Lance sh powerpilot update après vérification.'
}

check || true
last_check=$(date +%s)
while :; do
  atomic heartbeat "$(date +%s)"
  if [ -f "$state/request" ]; then
    IFS=' ' read -r action expected < "$state/request" || true
    status checking 'Traitement de la demande…'
    rm -f "$state/request"
    case "$action" in
      check) check || true ;;
      apply) apply "${expected:-}" ;;
      *) status error 'Demande inconnue.' ;;
    esac
    last_check=$(date +%s)
  elif [ "$(( $(date +%s) - last_check ))" -ge "$interval" ]; then
    check || true
    last_check=$(date +%s)
  fi
  sleep 1
done
