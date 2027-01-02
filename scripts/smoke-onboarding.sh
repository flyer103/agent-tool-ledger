#!/bin/sh
# Clean-environment onboarding check. Packs the local tarball, installs it into
# an empty HOME, follows the README setup commands, and replays documented
# Claude Code and Codex hook payloads.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
WORKDIR=$(mktemp -d /tmp/atl-smoke-XXXXXX)
cleanup() {
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

HOME="$WORKDIR/home"
PREFIX="$WORKDIR/prefix"
mkdir -p "$HOME" "$PREFIX"
export HOME

cd "$ROOT"
npm run build >/dev/null
TARBALL=$(npm pack --silent --pack-destination "$WORKDIR")
npm install -g --prefix "$PREFIX" "$WORKDIR/$TARBALL" >/dev/null
PATH="$PREFIX/bin:$PATH"
export PATH

fail() {
  echo "smoke-onboarding: $*" >&2
  exit 1
}

need_file() {
  [ -f "$1" ] || fail "missing $1"
}

echo "== install =="
agent-tool-ledger --version

echo "== claude-code setup =="
agent-tool-ledger setup claude-code
need_file "$HOME/.agent-tool-ledger/policy.json"
need_file "$HOME/.claude/settings.json"
CC_CMD=$(node -e '
  const fs = require("fs");
  const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const command = settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;
  if (!command) process.exit(2);
  process.stdout.write(command);
' "$HOME/.claude/settings.json") || fail "Claude Code setup did not write a PreToolUse command"
echo "claude hook: $CC_CMD"
printf '%s\n' "$CC_CMD" | grep -q 'hook --dialect claude-code' || fail "Claude Code hook command missing dialect"
node -e '
  const fs = require("fs");
  const policy = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const rule = (policy.rules || []).find((entry) => entry.id === "deny-destructive-shell");
  if (!rule || !Array.isArray(rule.tool) || !rule.tool.includes("Bash")) process.exit(2);
' "$HOME/.agent-tool-ledger/policy.json" || fail "setup policy is missing the init deny-destructive-shell Bash rule"

echo "== starter policy denies destructive Bash =="
CC_DENY='{"session_id":"abc123","transcript_path":"/home/user/.claude/projects/demo/transcript.jsonl","cwd":"/home/user/my-project","permission_mode":"default","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"rm -rf /tmp/x"},"tool_use_id":"toolu_rm_deny"}'
DENY_OUT=$(printf '%s\n' "$CC_DENY" | sh -c "$CC_CMD")
printf '%s\n' "$DENY_OUT"
printf '%s\n' "$DENY_OUT" | grep -q '"permissionDecision":"deny"' || fail "Claude Code Bash rm -rf /tmp/x was not denied after setup"

CC_PRE='{"session_id":"abc123","prompt_id":"550e8400-e29b-41d4-a716-446655440000","transcript_path":"/home/user/.claude/projects/demo/transcript.jsonl","cwd":"/home/user/my-project","permission_mode":"default","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"npm test","description":"Run test suite","timeout":120000,"run_in_background":false},"tool_use_id":"toolu_01ABC123"}'
CC_POST='{"session_id":"abc123","transcript_path":"/home/user/.claude/projects/demo/transcript.jsonl","cwd":"/home/user/my-project","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"npm test","description":"Run test suite"},"tool_response":{"stdout":"ok","stderr":"","interrupted":false},"tool_use_id":"toolu_01ABC123","duration_ms":12}'
printf '%s\n' "$CC_PRE" | sh -c "$CC_CMD" >/dev/null
printf '%s\n' "$CC_POST" | sh -c "$CC_CMD" >/dev/null

echo "== codex setup =="
agent-tool-ledger setup codex
need_file "$HOME/.codex/hooks.json"
CX_CMD=$(node -e '
  const fs = require("fs");
  const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const command = settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;
  if (!command) process.exit(2);
  process.stdout.write(command);
' "$HOME/.codex/hooks.json") || fail "Codex setup did not write a PreToolUse command"
echo "codex hook: $CX_CMD"
printf '%s\n' "$CX_CMD" | grep -q 'hook --dialect codex' || fail "Codex hook command missing dialect"

CX_PRE='{"session_id":"thr_123","transcript_path":null,"cwd":"/workspace","hook_event_name":"PreToolUse","model":"gpt-5","permission_mode":"default","turn_id":"turn_456","tool_name":"Bash","tool_use_id":"call_789","tool_input":{"command":"npm test"}}'
CX_POST='{"session_id":"thr_123","transcript_path":null,"cwd":"/workspace","hook_event_name":"PostToolUse","model":"gpt-5","permission_mode":"default","turn_id":"turn_456","tool_name":"Bash","tool_use_id":"call_789","tool_input":{"command":"npm test"},"tool_response":"ok"}'
printf '%s\n' "$CX_PRE" | sh -c "$CX_CMD" >/dev/null
printf '%s\n' "$CX_POST" | sh -c "$CX_CMD" >/dev/null

echo "== setup is idempotent =="
agent-tool-ledger setup claude-code | grep -q 'already configured' || fail "second Claude Code setup was not idempotent"
agent-tool-ledger setup codex | grep -q 'already configured' || fail "second Codex setup was not idempotent"

echo "== report =="
REPORT=$(agent-tool-ledger report --since 24h)
printf '%s\n' "$REPORT"
printf '%s\n' "$REPORT" | grep -q 'claude-code/Bash' || fail "report missing Claude Code Bash call"
printf '%s\n' "$REPORT" | grep -q 'codex/Bash' || fail "report missing Codex Bash call"
printf '%s\n' "$REPORT" | grep -q 'hook:claude-code' || fail "report missing hook:claude-code source"
printf '%s\n' "$REPORT" | grep -q 'hook:codex' || fail "report missing hook:codex source"
printf '%s\n' "$REPORT" | grep -q 'Suggestions' || fail "report missing Suggestions section"
printf '%s\n' "$REPORT" | grep -q 'Trends' || fail "report missing Trends section"

LEDGER="$HOME/.agent-tool-ledger/ledger.jsonl"
need_file "$LEDGER"
grep -q '"tool":"Bash"' "$LEDGER" || fail "ledger missing Bash tool_call"

echo "== doctor =="
DOCTOR=$(agent-tool-ledger doctor)
printf '%s\n' "$DOCTOR"
printf '%s\n' "$DOCTOR" | grep -q 'ok .*claude-code.config' || fail "doctor did not report Claude Code hooks ok"
printf '%s\n' "$DOCTOR" | grep -q 'ok .*codex.config' || fail "doctor did not report Codex hooks ok"
printf '%s\n' "$DOCTOR" | grep -q 'doctor: ok' || fail "doctor did not exit cleanly after setup"
echo "smoke-onboarding: ok"
