#!/usr/bin/env sh
set -eu
state="${DATA_DIR:-/data}/update"
mkdir -p "$state"
revision() { cat "$state/reload" 2>/dev/null || printf '%s\n' initial; }
child=''
stop() {
  [ -n "$child" ] || return 0
  echo "Arrêt du processus Web (PID $child)"
  kill -TERM "$child" 2>/dev/null || true
  attempts=0
  while kill -0 "$child" 2>/dev/null && [ "$attempts" -lt 4 ]; do
    sleep 1
    attempts=$((attempts + 1))
  done
  if kill -0 "$child" 2>/dev/null; then
    echo "Délai d'arrêt dépassé : arrêt forcé du processus Web"
    kill -KILL "$child" 2>/dev/null || true
  fi
  wait "$child" 2>/dev/null || true
  child=''
}
trap 'stop; exit 0' INT TERM
while :; do
  current=$(revision)
  echo "Démarrage du processus Web (révision $current)"
  POWERPILOT_REVISION="$current" node "${POWERPILOT_APP_DIR:-/app}/server.mjs" &
  child=$!
  while [ "$(revision)" = "$current" ]; do
    if ! kill -0 "$child" 2>/dev/null; then
      wait "$child" || true
      child=''
      sleep 2
      break
    fi
    sleep 1
  done
  if [ "$(revision)" != "$current" ]; then echo "Nouvelle révision détectée : $(revision)"; fi
  stop
done
