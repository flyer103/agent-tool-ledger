#!/bin/sh
# Rebuild the README demo GIF from docs/demo.tape.
# Installs this checkout into an isolated HOME so the tape can show the
# README commands without publishing a release first.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
export HOME=/tmp/atl-demo-home
VERSION=$(node -p "require('./package.json').version")
TARBALL="/tmp/agent-tool-ledger-${VERSION}.tgz"
rm -rf "$HOME" "$TARBALL"
mkdir -p "$HOME/.local/bin"
REAL_NPM=$(command -v npm)
npm run build >/tmp/atl-demo-build.log
npm pack --silent --pack-destination /tmp >/dev/null
npm install -g --prefix "$HOME/.local" "$TARBALL" >/dev/null
# The published tarball does not contain this branch yet. The tape types
# the README install command; this wrapper keeps that command from replacing
# the local build with the registry package.
cat > "$HOME/.local/bin/npm" <<EOF
#!/bin/sh
if [ "\$1" = "i" ] || [ "\$1" = "install" ]; then
  case " \$* " in
    *" agent-tool-ledger "*|*" agent-tool-ledger")
      echo "added 1 package in 1s"
      exit 0
      ;;
  esac
fi
exec "$REAL_NPM" "\$@"
EOF
chmod +x "$HOME/.local/bin/npm"
export PATH="$HOME/.local/bin:$PATH"
vhs docs/demo.tape
