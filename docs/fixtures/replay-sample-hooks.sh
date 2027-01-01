#!/bin/sh
# Replay the synthetic hook payloads into a ledger. Fake values only.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI=${AGENT_TOOL_LEDGER_CLI:-agent-tool-ledger}
POLICY=${AGENT_TOOL_LEDGER_POLICY:-"$ROOT/docs/fixtures/sample-policy.json"}
LEDGER=${AGENT_TOOL_LEDGER_PATH:-"$HOME/.agent-tool-ledger/ledger.jsonl"}
export ROOT CLI POLICY LEDGER
exec node "$ROOT/docs/fixtures/replay-sample-hooks.mjs"
