#!/usr/bin/env sh
set -eu
state="${DATA_DIR:-/data}/update"
mkdir -p "$state"
revision() { cat "$state/reload" 2>/dev/null || printf '%s\n' initial; }
child=''
stop() {
  if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
}
trap 'stop; exit 0' INT TERM
while :; do
  current=$(revision)
  POWERDESK_REVISION="$current" node "${POWERDESK_APP_DIR:-/app}/server.mjs" &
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
  stop
  child=''
done
