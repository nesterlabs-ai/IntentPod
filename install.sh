#!/bin/sh
set -eu

INSTALL_SOURCE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if ! command -v node >/dev/null 2>&1; then
  echo 'IntentPod needs Node.js 22 or newer. Install it from https://nodejs.org, then run ./install.sh again.' >&2
  exit 1
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo 'Update Node.js to version 22 or newer at https://nodejs.org, then run ./install.sh again.' >&2
  exit 1
fi
exec node "$INSTALL_SOURCE/tools/cli/intentpod.mjs" install --source "$INSTALL_SOURCE" "$@"
