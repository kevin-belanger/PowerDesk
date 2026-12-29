#!/usr/bin/env sh
set -eu
repo="${POWERPILOT_REPO:-/repo}"
state="${POWERPILOT_STATE:-/data/update}"
interval="${POWERPILOT_CHECK_INTERVAL:-120}"
timeout_seconds="${POWERPILOT_HEALTH_TIMEOUT:-60}"
full_update="${POWERPILOT_FULL_UPDATE:-0}"
job_name=powerpilot-ai-update-job
export GIT_TERMINAL_PROMPT=0
cd "$repo"
while [ ! -d "$state" ]; do sleep 1; done
atomic() { printf '%s\n' "$2" > "$state/.$1.$$"; mv -f "$state/.$1.$$" "$state/$1"; }
current=''; latest=''; available_version=''
status() {
  printf '%s\n%s\n%s\n%s\n%s\n%s\n' "$1" "$current" "$latest" "$available_version" "$2" "$(date +%s)" > "$state/.status.$$"
  mv -f "$state/.status.$$" "$state/status"
}
git_run() { git -c core.hooksPath=/dev/null "$@"; }
compose() { docker compose --project-directory "$repo" -f "$repo/compose.yaml" "$@"; }
job_active() {
  [ "$full_update" = 1 ] &&
    [ "$(docker inspect --format '{{.State.Running}}' "$job_name" 2>/dev/null || true)" = true ]
}
allowed_origin() {
  case "$(git_run remote get-url origin 2>/dev/null || true)" in
    https://github.com/kevin-belanger/PowerDesk.git|https://github.com/kevin-belanger/PowerDesk|https://github.com/kevin-belanger/PowerPilot-AI.git|https://github.com/kevin-belanger/PowerPilot-AI) return 0 ;;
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
  # En mode de développement sans Docker, seul le redémarrage du processus Web est possible.
  if [ "$full_update" != 1 ]; then
    for path in $(git_run diff --name-only "$current" "$latest"); do
      case "$path" in app/package.json|app/package-lock.json)
        status manual 'Les dépendances changent. Lance sh powerpilot update.'; return 1 ;;
        app/*|README.md|tests/*|.gitignore) ;; *)
        status manual 'Cette version modifie le déploiement. Lance sh powerpilot update.'; return 1 ;;
      esac
    done
  fi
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
deploy() {
  target=$1
  if [ "$full_update" = 1 ]; then
    # Arrête le processus Web avant de remplacer ses dépendances. Une preuve
    # de démarrage laissée par l'ancien conteneur ne peut ainsi pas valider la MAJ.
    compose config --quiet || return 1
    compose stop powerpilot || return 1
    compose run --rm --no-deps -T powerpilot sh /runtime/setup.sh || return 1
  fi
  rm -f "$state/active" || return 1
  atomic reload "$target" || return 1
  if [ "$full_update" = 1 ]; then
    # Le job est un conteneur ponctuel distinct : il survit à cette recréation.
    compose up -d --no-build --force-recreate --wait --wait-timeout "$timeout_seconds" || return 1
  fi
  wait_for_app "$target"
}
apply() {
  expected=$1
  check || return 0
  if [ "$current" = "$latest" ]; then return 0; fi
  if [ "$expected" != "$latest" ]; then status available 'Une nouvelle version est arrivée. Confirme à nouveau.'; return 0; fi
  old=$current
  status applying 'Installation du code, des dépendances et des services…'
  if ! git_run merge --ff-only "$latest"; then status error 'La mise à jour Git a échoué.'; return 0; fi
  if deploy "$latest"; then
    current=$latest
    status current 'Mise à jour installée. PowerPilot AI a redémarré.'
    return 0
  fi
  status rollback 'La nouvelle version ne démarre pas. Restauration de la version précédente…'
  if [ "$(git_run rev-parse HEAD)" = "$latest" ] && [ -z "$(git_run status --porcelain --untracked-files=no)" ] && git_run reset --keep "$old"; then
    current=$old
    if deploy "$old"; then status error 'La mise à jour a échoué. La version précédente est restaurée.'; return 0; fi
  fi
  status error 'La restauration automatique a échoué. Lance sh powerpilot update après vérification.'
}
# Le conteneur ponctuel réutilise le même script, copié dans /tmp au démarrage.
if [ "${1:-}" = --apply ]; then
  apply "${2:-}"
  exit 0
fi
if ! job_active; then check || true; fi
last_check=$(date +%s)
while :; do
  atomic heartbeat "$(date +%s)"
  if job_active; then
    # Un nouvel updater peut démarrer pendant que le job recrée les services.
    # Ne pas écraser les messages du job ni traiter une seconde demande.
    last_check=$(date +%s)
  elif [ -f "$state/request" ]; then
    IFS=' ' read -r action expected < "$state/request" || true
    status checking 'Traitement de la demande…'
    rm -f "$state/request"
    case "$action" in
      check) check || true ;;
      apply)
        if [ "$full_update" = 1 ]; then
          status applying 'Démarrage du conteneur de mise à jour…'
          if ! compose run -d --rm --no-deps -T --name "$job_name" updater --apply "${expected:-}"; then
            status error 'Impossible de démarrer le conteneur de mise à jour.'
          fi
        else
          apply "${expected:-}"
        fi ;;
      *) status error 'Demande inconnue.' ;;
    esac
    last_check=$(date +%s)
  elif [ "$(( $(date +%s) - last_check ))" -ge "$interval" ]; then
    check || true
    last_check=$(date +%s)
  fi
  sleep 1
done
