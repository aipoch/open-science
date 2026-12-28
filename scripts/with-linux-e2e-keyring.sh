#!/usr/bin/env bash
# Usage: xvfb-run -a bash scripts/with-linux-e2e-keyring.sh npx playwright test ...
set -euo pipefail
umask 077
vault=$(mktemp -d /tmp/open-science-e2e-vault.XXXXXXXX)
trap 'rm -rf -- "$vault"' EXIT
mkdir -p "$vault/runtime" "$vault/data" "$vault/config"
unset GNOME_KEYRING_CONTROL GNOME_KEYRING_PID DBUS_SESSION_BUS_ADDRESS
export XDG_RUNTIME_DIR="$vault/runtime"
# Start the service with private storage before Playwright assigns a HOME per profile.
# Electron and its Node service inherit the same bus across application restarts.
dbus-run-session -- bash -euo pipefail -c '
  vault=$1
  shift
  head -c 32 /dev/urandom | base64 | env HOME="$vault" XDG_DATA_HOME="$vault/data" \
    XDG_CONFIG_HOME="$vault/config" gnome-keyring-daemon --unlock --components=secrets >/dev/null
  service=org.freedesktop.secrets
  collection=$(busctl --user --timeout=5s call "$service" /org/freedesktop/secrets \
    org.freedesktop.Secret.Service ReadAlias s default | cut -d \" -f 2)
  if [[ $collection != /org/freedesktop/secrets/collection/* ]] ||
     [[ $(busctl --user --timeout=5s get-property "$service" "$collection" org.freedesktop.Secret.Collection Locked) != "b false" ]]; then
    echo "The isolated Secret Service default collection is unavailable or locked." >&2
    exit 1
  fi
  exec "$@"
' e2e-keyring "$vault" "$@"
