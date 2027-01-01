#!/bin/sh
# Rebuild the README demo GIF from docs/demo.tape.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
export HOME=/tmp/atl-demo-home
rm -rf "$HOME" /tmp/agent-tool-ledger-0.2.1.tgz
mkdir -p "$HOME"
npm run build >/tmp/atl-demo-build.log
vhs docs/demo.tape
