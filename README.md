# agent-tool-ledger

See which agent tools filled the context window, leaked a secret, or hit a policy rule — from a local ledger, in one report.

```bash
npm i -g agent-tool-ledger
```

Requires Node.js 20 or newer. No runtime dependencies. `npx -y agent-tool-ledger --help` works without a global install; hooks need `agent-tool-ledger` on `PATH`.

Claude Code, one command after install:

```bash
agent-tool-ledger setup claude-code
```

Codex:

```bash
agent-tool-ledger setup codex
```

`setup` writes `~/.agent-tool-ledger/policy.json` if it is missing and merges the hook into the user config. Existing policy files and unrelated hooks stay in place.

![Install, record a synthetic session, and print the report](docs/demo.gif)

The GIF is generated from `docs/demo.tape` with [vhs](https://github.com/charmbracelet/vhs) (`sh docs/render-demo.sh`). The visible commands are `npm i -g agent-tool-ledger`, `agent-tool-ledger setup claude-code`, a labeled sample-data replay of `docs/fixtures/` (fake values only), and `agent-tool-ledger report --since 24h`. It is not a recording of a real session.

As of 2026-12-31, the maintainer's ledger held real usage recorded from 2026-12-29 to 2026-12-31: 3435 top-level tool calls, plus 1722 nested calls. Context Load was 17,576,391 bytes (~4.39M tokens) of tool results, excluding a further 11.6MB from nested calls. The tool detected 8 secret findings in tool results and issued 11 policy warnings. On 2026-12-31, a single MCP search tool returned 1.33MB across 33 nested calls.

## Claude Code

`agent-tool-ledger setup claude-code` writes this user-level `~/.claude/settings.json` config. To paste it by hand instead:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "agent-tool-ledger hook --dialect claude-code --policy \"$HOME/.agent-tool-ledger/policy.json\""
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "agent-tool-ledger hook --dialect claude-code --policy \"$HOME/.agent-tool-ledger/policy.json\""
          }
        ]
      }
    ]
  }
}
```

Then use Claude Code as usual and run `agent-tool-ledger report --since 24h`.

## Codex

`agent-tool-ledger setup codex` writes this user-level `$CODEX_HOME/hooks.json` config (default `~/.codex/hooks.json`). Codex requires you to review and trust a new hook with `/hooks` before it runs. To paste it by hand instead:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "agent-tool-ledger hook --dialect codex --policy \"$HOME/.agent-tool-ledger/policy.json\""
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "agent-tool-ledger hook --dialect codex --policy \"$HOME/.agent-tool-ledger/policy.json\""
          }
        ]
      }
    ]
  }
}
```

## Cursor / MCP

Point the MCP client at `wrap` and leave the upstream server command after `--`. Cursor uses `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": [
        "-y",
        "agent-tool-ledger",
        "wrap",
        "--name",
        "filesystem",
        "--policy",
        "./agent-tool-ledger.policy.json",
        "--redact-secrets",
        "--",
        "npx",
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/Users/me/projects"
      ]
    }
  }
}
```

Claude Code MCP servers can use the same `wrap` argv in `~/.claude.json` or the project `.mcp.json`. Codex MCP servers use `~/.codex/config.toml`:

```toml
[mcp_servers.filesystem]
command = "npx"
args = ["-y", "agent-tool-ledger", "wrap", "--name", "filesystem", "--policy", "./agent-tool-ledger.policy.json", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/Users/me/projects"]
```

The proxy speaks newline-delimited JSON-RPC 2.0 on stdio. Stdout is reserved for MCP frames. Diagnostics go to stderr and the ledger. Default ledger path: `~/.agent-tool-ledger/ledger.jsonl`. Override with `--ledger` or `AGENT_TOOL_LEDGER_PATH`.

Keep `--name` stable on `wrap` so reports group calls by server.

## Use as a hook (Claude Code / Codex / dsh)

`agent-tool-ledger hook` reads one hook event JSON object on stdin. It handles `PreToolUse` and `PostToolUse`. Other events exit 0; `SessionStart` and `Stop`/`SessionEnd` also write a session record.

`agent-tool-ledger init` writes `./agent-tool-ledger.policy.json`. That project-relative path is only for project-level configs. User-level configs run in whatever project is open, so point them at a home policy instead:

```bash
agent-tool-ledger init --out "$HOME/.agent-tool-ledger/policy.json"
```

`--policy` is resolved by the CLI and does not expand `~`. Use `$HOME` or an absolute path. A missing policy file is logged as unreadable and, by default, the hook exits 0 and allows the call.

```bash
agent-tool-ledger hook --policy "$HOME/.agent-tool-ledger/policy.json" --ledger "$HOME/.agent-tool-ledger/ledger.jsonl"
```

Omit `--dialect` to detect Codex from `turn_id` or `"transcript_path": null`. Otherwise the payload is treated as Claude Code. Pass `--dialect claude-code` or `--dialect codex` to force the protocol. Pass `--host <name>` to record built-in tools under that server label; the default is the dialect name. `mcp__<server>__<tool>` names keep the MCP server. `source` stays `hook:<dialect>`.

On `PreToolUse`, a matching `deny` rule, or a secret in the tool input when `secretAction` is `deny` or `ask`, blocks the call. A matching `warn` rule, or a secret in the tool input when `secretAction` is `warn`, is allowed and written to the ledger as `decision: "warn"`. Claude Code `ask` returns `permissionDecision: "ask"` and writes `decision: "ask"` so `report` can show it. Codex has no ask path, so ask becomes deny and the reason says so. On `PostToolUse`, the hook records duration and secret findings. `report` counts a call once when both `PreToolUse` and `PostToolUse` carry the same `tool_use_id` in the same session: it keeps the completion's duration and result size, and keeps warn, deny, ask, and secret data from the earlier line. `--redact-secrets` asks the host to replace secrets in the tool result.

Hook-mode `durationMs` is `0` when the host does not send a duration. Claude Code documents `duration_ms` as optional on `PostToolUse`, and the dsh Claude Code and Codex bridges build `PostToolUse` payloads without that field. When every call in the selected window is from a hook source, `report` prints latency as `n/a (hook mode)` and shows average result tokens in the top-tools table.

Malformed stdin or a ledger write failure is logged to stderr and exits 0, so the host agent keeps running. Set `"failClosed": true` in the policy to deny instead. An unreadable or invalid policy is never silent: `hook` writes the validation error to stderr on every invocation and appends a `policy_error` ledger record. With `"failClosed": true` the tool call is denied and the validation error is the reason. With the default `"failClosed": false` the call is allowed so the host is not bricked, and `report` prints `⚠ policy invalid: ... — rules NOT enforced` at the top. A `hook` argument or usage error prints the message to stderr and exits 1, which Claude Code and Codex treat as a non-blocking hook error; exit 2 would block the tool call.

Hook ledger lines carry `"source": "hook:claude-code"` or `"source": "hook:codex"`. MCP `wrap` lines carry `"source": "wrap"`. `report` prints those counts.

### Claude Code

The first-screen snippet is the user-level `~/.claude/settings.json` config. Project-level `.claude/settings.json` can use the `init` default instead: `--policy ./agent-tool-ledger.policy.json`.

### Codex

The first-screen snippet is the user-level `$CODEX_HOME/hooks.json` config. A trusted project's `.codex/hooks.json` can use `--policy ./agent-tool-ledger.policy.json`. Codex requires you to review and trust a new hook with `/hooks` before it runs.

### DeepSeek Harness (dsh)

This Desktop setup was verified end to end on dsh `0.4.0-rc.1` Desktop on macOS on 2026-12-29. dsh runs an unmodified Claude Code `hooks.json` through `@deepseek-ai/dsh-hooks-claude-code`. The bridge reads `configPath` once at process start.

1. Install `agent-tool-ledger` globally and create the policy:

   ```bash
   npm i -g agent-tool-ledger
   agent-tool-ledger init --out "$HOME/.agent-tool-ledger/policy.json"
   ```

2. Write `$HOME/.agent-tool-ledger/dsh-hooks.json` in Claude Code hooks format. Omit `matcher` so the hooks apply to every tool. Use absolute paths and `--host dsh` so report labels built-in tools as `dsh/<tool>` while `source` stays `hook:claude-code`. If the Desktop app's `PATH` may not contain `node`, use `/abs/path/to/node /abs/path/to/agent-tool-ledger/dist/cli.js hook ...` instead of `agent-tool-ledger hook ...`.

   ```json
   {
     "hooks": {
       "PreToolUse": [
         {
           "hooks": [
             {
               "type": "command",
               "command": "agent-tool-ledger hook --dialect claude-code --host dsh --policy /Users/me/.agent-tool-ledger/policy.json",
               "timeout": 10
             }
           ]
         }
       ],
       "PostToolUse": [
         {
           "hooks": [
             {
               "type": "command",
               "command": "agent-tool-ledger hook --dialect claude-code --host dsh --policy /Users/me/.agent-tool-ledger/policy.json",
               "timeout": 10
             }
           ]
         }
       ]
     }
   }
   ```

3. Install the bridge and its required peer. This worked while Desktop was running. Without `@deepseek-ai/dsh-hook-protocol` the bridge did not load.

   ```bash
   dsh plugin --profile desktop add @deepseek-ai/dsh-hooks-claude-code@<dsh version> @deepseek-ai/dsh-hook-protocol@<dsh version>
   ```

   After every dsh upgrade, rerun this command with the new version, restart Desktop, and confirm a new call appears with `agent-tool-ledger report --since 1h`. The packages pin exact dsh versions, and dsh refuses to load a mismatched bridge, so recording and deny rules silently stop.

4. Back up `$DSH_HOME/profiles/desktop/cordis.patch.yml`, then append. Replace `/Users/me` with your absolute home directory:

   ```yaml
   - insert:
       - id: hooks-claude-code
         name: '@deepseek-ai/dsh-hooks-claude-code'
         config:
           configPath: /Users/me/.agent-tool-ledger/dsh-hooks.json
   - id: sandbox-policy
     config:
       mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
       workspaceRoot: !!js process.cwd()
       additionalWritableRoots:
         - /Users/me/.agent-tool-ledger
   ```

   The second row is required because dsh runs hook commands through its shell executor under the `workspace-write` sandbox even when the session preset is `danger-full-access`. Without that writable root, every ledger append fails with `EPERM` (hook stderr: `audit record dropped: EPERM`), while the hook still exits 0 and dsh keeps running. A patch replaces a row's whole config (no deep merge), so `mode` and `workspaceRoot` are copied from dsh-base. `additionalWritableRoots` must be a physical absolute directory that exists.

5. Fully quit and reopen Desktop. Config is read at startup. Run any bash tool call in a new session, then `agent-tool-ledger report` should show `dsh/bash` under top tools and `hook:claude-code` under sources. dsh session logs contain `hook/invoked` and `hook/result` events.

The Claude Code bridge documents that `PostToolUse` `updatedToolOutput` is unsupported. On dsh, `--redact-secrets` therefore does not rewrite the tool result the model sees, so omit it from the dsh example. A `decision: "block"` still reaches the model as post-tool feedback. The Codex bridge README documents post-tool blocking feedback and does not document output rewrite; treat dsh Codex redaction the same way unless that bridge later says it applies `updatedToolOutput`.

Hook `durationMs` is `0` on dsh because the Claude Code and Codex bridges build `PostToolUse` payloads without a duration.

The same hook command works under `@deepseek-ai/dsh-hooks-codex` with a Codex `hooks.json` and `--dialect codex`. That bridge reduces every tool input to `{ "command": "..." }`, so argument regexes only see that field. Its `configPath` is also resolved against the process launch cwd, so use an absolute path there too.

## Doctor

`agent-tool-ledger doctor` checks the hook commands already written by `setup` and the dsh integration. It reads Claude Code `~/.claude/settings.json`, Codex `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`), and `~/.agent-tool-ledger/dsh-hooks.json`. For each ledger hook it confirms the executable resolves and any referenced `cli.js` exists, then runs the ledger binary with `--version`. When `dsh` is on `PATH`, or at the macOS Desktop app path `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`, it compares the runtime version to the exact `@deepseek-ai/dsh-*` peers of `@deepseek-ai/dsh-hooks-claude-code` and `@deepseek-ai/dsh-hook-protocol` in `$DSH_HOME/profiles/<name>` (default `~/.dsh`). If `dsh-hooks.json` is configured and neither CLI is found, doctor warns that the peer check was skipped and asks you to put `dsh` on `PATH` (for example `/usr/local/bin`). Last ledger writes are split by harness. New hook records store a `host` field (`claude-code`, `codex`, `dsh`, …). Older records without `host` infer the harness from other records in the same `sessionId` when any of them has `server: dsh`; otherwise a `server: dsh` record is dsh and the rest follow `source`. Doctor prints human names (`Claude Code`, `Codex`, `dsh`) and reports dsh separately from Claude Code. Doctor does not use the network, start MCP servers, or print secrets.

```text
ok       claude-code.config  ledger hooks found in /tmp/atl-smoke-uJ9s95/home/.claude/settings.json
ok       claude-code.PreToolUse.executable  executable resolves: /tmp/atl-smoke-uJ9s95/prefix/bin/agent-tool-ledger
ok       claude-code.PreToolUse.version  ledger --version: 0.6.0
ok       claude-code.PostToolUse.executable  executable resolves: /tmp/atl-smoke-uJ9s95/prefix/bin/agent-tool-ledger
ok       claude-code.PostToolUse.version  ledger --version: 0.6.0
ok       codex.config  ledger hooks found in /tmp/atl-smoke-uJ9s95/home/.codex/hooks.json
ok       codex.PreToolUse.executable  executable resolves: /tmp/atl-smoke-uJ9s95/prefix/bin/agent-tool-ledger
ok       codex.PreToolUse.version  ledger --version: 0.6.0
ok       codex.PostToolUse.executable  executable resolves: /tmp/atl-smoke-uJ9s95/prefix/bin/agent-tool-ledger
ok       codex.PostToolUse.version  ledger --version: 0.6.0
skipped  dsh.config  not installed: /tmp/atl-smoke-uJ9s95/home/.agent-tool-ledger/dsh-hooks.json
skipped  dsh.runtime  not installed: dsh not on PATH
ok       ledger.claude-code  last write 2027-01-01 15:27:23 (Claude Code)
ok       ledger.codex  last write 2027-01-01 15:27:23 (Codex)
doctor: ok
```

A missing node path, unreadable file, or JSON parse error is `fail` and names the path. A `--version` probe failure names the executable and the probed `cli.js`. A dsh plugin whose exact peer is not the current runtime prints the reinstall command, for example `dsh plugin --profile desktop add @deepseek-ai/dsh-hooks-claude-code@0.4.0-rc.1 @deepseek-ai/dsh-hook-protocol@0.4.0-rc.1`, and reminds you to restart dsh. Exit 0 when every check is `ok`, `warn`, or `skipped`; non-zero when any check is `fail`. `--json` prints the same results.

## Commands

```text
agent-tool-ledger wrap [--name <server>] [--policy <path>] [--ledger <path>] [--redact-secrets] -- <cmd> [args...]
agent-tool-ledger hook [--dialect claude-code|codex] [--host <name>] [--policy <path>] [--ledger <path>] [--redact-secrets]
agent-tool-ledger report [--ledger <path>] [--policy <path>] [--since <duration>] [--server <name>] [--json]
agent-tool-ledger init [--out <path>] [--force]
agent-tool-ledger setup claude-code|codex
agent-tool-ledger doctor [--json] [--ledger <path>]
```

`--since` accepts `30m`, `24h`, `7d`, and `1w`.

## Policy

`agent-tool-ledger init` writes `./agent-tool-ledger.policy.json`. Pass `--out "$HOME/.agent-tool-ledger/policy.json"` for the user-level hook configs above. Omit `--policy` and `AGENT_TOOL_LEDGER_POLICY` to allow every call.

```json
{
  "defaultAction": "allow",
  "rules": [
    {
      "id": "deny-force-delete",
      "server": "filesystem",
      "tool": "*delete*",
      "argPatterns": ["\"force\"\\s*:\\s*true"],
      "action": "deny",
      "reason": "Forced delete"
    },
    {
      "id": "warn-env",
      "tool": "*env*",
      "action": "warn",
      "reason": "Environment or secret-bearing tool"
    }
  ]
}
```

Rules are evaluated in order. The first match wins. `server` and `tool` are exact strings or globs (`fs_*`, `*_delete`). `argPatterns` are regular expressions matched against the serialized tool arguments; any one pattern is enough. `"outward": true` matches only when the same deterministic classifier `report` uses finds a hard-to-reverse outward action (`git push`, tag push, `gh release create`, `npm`/`pnpm`/`yarn publish`, `docker push`, `gh pr merge`) in the tool arguments. Actions are `allow`, `deny`, `warn`, and `ask`.

Outward actions should default to `ask` with `"failClosed": true`. A classifier that silently fails is no guard; fail closed.

```json
{
  "defaultAction": "allow",
  "failClosed": true,
  "rules": [
    {
      "id": "ask-outward",
      "tool": ["*shell*", "Bash", "bash", "exec_command", "local_shell", "shell_command", "Shell", "run_terminal_cmd", "PowerShell", "Monitor"],
      "outward": true,
      "action": "ask",
      "reason": "Outward, hard-to-reverse action"
    }
  ]
}
```

The policy file is validated when it is loaded. Unknown keys at the top level or inside a rule are errors that name the field and its location, for example `policy.json: rules[2]: unknown field "patterns" (did you mean "argPatterns"?)`. `wrap` and `report --policy` print that error and exit non-zero. A misspelled `rules` key is rejected at load.

Optional policy fields: `secretAction` (`allow`, `warn`, `deny`, or `ask`; default `warn`) decides what a secret finding does, `failClosed` (default `false`) makes hook observation failures deny instead of exiting 0, and `recordMatchedArgs` (default `false`) stores a masked, truncated `argPreview` on a `tool_call` whose decision is not `allow` or that has secret findings.

On `deny`, the request is not forwarded. The client receives a JSON-RPC result with `isError: true` and a message of the form `Blocked by agent-tool-ledger policy (<rule>): <reason>`.

## What gets recorded

Each ledger line is a versioned JSON object: `session_start`, `tools_catalog`, `tool_call`, `session_end`, or `policy_error`. Records may include `source` (`wrap`, `hook:claude-code`, or `hook:codex`). Hook records also store `host` (`claude-code`, `codex`, `dsh`, or another `--host` label) so last-write and Trends attribution do not depend on `source` alone. A `policy_error` stores the validation message and no tool arguments or secrets.

A `tool_call` stores the timestamp, session, server, tool, decision, optional matched rule, duration, argument and result sizes, error flag, and secret findings. Findings keep a rule id, direction (`arg` or `result`), and a masked preview such as `ghp_****9f2a`. Raw secrets and raw arguments are not written unless `recordMatchedArgs` is enabled; then a matched call stores only a masked, truncated `argPreview` of the tool input (JSON-serialized, secret-scanner matches replaced by their masked previews, whitespace collapsed, at most 160 characters). Plain allowed calls never get that field, except an outward action, which stores a redacted command `argPreview` plus `outwardKind` so `report` can list it.

Call Summary counts `asked` next to allowed, denied, and warned, so those four numbers add up to `calls`. When the selected window has outward actions, `report` prints an `Outward Actions` section: chronological rows with time, source (`claude-code`, `codex`, `dsh`, or `wrap`), session, action kind, policy decision, and the redacted command text. A `git push` flags `force` when detectable. Default-branch state is tri-state: an explicit `main` or `master` refspec shows that branch name, another explicit branch shows nothing extra, and a missing refspec or `HEAD` shows `default branch?`. An approved ask is listed as `ask -> approved`. `--dry-run` publishes and pushes are omitted. The section is omitted when the window has none. `--json` includes the same `outwardActions` array. Detection is deterministic and does not call a model. Quoted text such as `echo "git push"` is not treated as a push. If the outward classifier throws, the hook writes a `policy_error` record. An existing deny or ask is kept. Only when no decision was made does `failClosed: true` deny the call; `failClosed: false` allows it and prints the failure to stderr. `report` says whether those calls were denied or allowed.

`report` ends with a `Suggestions` section. Each line names a concrete tool and the number behind it, then says what to do. The rules use totals the report already computes: an invalid policy, secret findings, nested errors, policy warn/deny matches, a single result of at least 32 KiB, and a tool that holds at least 40% of Context Load once that load is at least 1000 estimated tokens. Policy-match lines name the recorded rule id and count. Nested-error lines name the parent tool when that parent call is present. Unredacted-secret lines say to add `--redact-secrets` to the hook command. At most five suggestions, ordered by impact. When nothing is actionable the section prints one `none` line. `--json` includes the same `suggestions` array.

When `report --since` selects a window, a `Trends` section compares that window with the previous equal-length window. With no `--since`, the rest of the report stays all time and Trends compares the last 24h with the 24h before. Per-tool rows use the same top-level call identity as Context Load: calls and result bytes now vs before, at most five rows, then `+N more` when the list is truncated. A regression is a tool that already ran in the previous window and whose result bytes are at least 2× that window and at least 100 KiB larger. New tools are those seen now and absent before; they appear only under `new`. A harness that wrote in the previous window and has no records now is a warning, using the same host attribution as `doctor` and human names (`Claude Code`, `Codex`, `dsh`). Deny, warn, and secret counts are one line. Human byte sizes are compact (`1.4 MB vs 248 KB`); `--json` keeps raw bytes. If the ledger has no records before the current window, Trends prints one line and skips deltas. If older records exist but the previous window is empty, Trends says `no records in previous <window> (<start> – <end>); earlier history exists from <historyStarts>` and prints the current-window tool table with no deltas, `new` list, or stopped-harness warnings. If history starts inside the previous window, Trends adds `baseline partial: history starts <time>` and still compares. `--json` includes the same `trends` object. `trends.comparison` is `none` when the previous window has no records (even if older history exists), `partial` only when the previous window has some records but history starts inside it, or `full` otherwise. `trends.reason` is `null` when the comparison is `full`, otherwise a short explanation.

```text
Trends
  last 24h vs previous 24h
  ⚠ Codex stopped writing: last write 2027-01-01 08:00:00, 0 records in this window
  regression search/web_search  390.6 KB vs 78.1 KB (5.0×, +312.5 KB)
  tool                                    calls                                bytes
  search/web_search                  1 vs 1 (0)      390.6 KB vs 78.1 KB (+312.5 KB)
  mock/fresh_tool                   1 vs 0 (+1)                120 B vs 0 B (+120 B)
  codex/Bash                        0 vs 1 (-1)                  0 B vs 20 B (-20 B)
  fs/read_file                       1 vs 1 (0)               420 B vs 400 B (+20 B)
  fs/delete_file                    1 vs 0 (+1)                     0 B vs 0 B (0 B)
  new mock/fresh_tool  1 call  120 B
  new fs/delete_file  1 call  0 B
  denied 1 vs 0 (+1)   warned 0 vs 1 (-1)   secrets 0 vs 0 (0)
```

When the selected window has `tool_call` records, `report` prints a `Context Load` section from top-level `resultBytes`: total result bytes and estimated tokens (`ceil(bytes / 4)`), the top 10 tools by total estimated tokens, the top 5 sessions, and the 5 heaviest single calls with a result (`resultBytes` > 0). Nested in-sandbox calls, whose `toolUseId` contains `:ptc:` (dsh `run_code` children such as `call_xx:ptc:1`), return to the sandbox rather than the model when the parent call is present. Their result bytes appear on one `nested` line and are excluded from estimated tokens. Call counts use one row per `sessionId` + `toolUseId`. Nested calls with a parent present are listed as `nested N in-sandbox, not counted in calls`; nested deny, warn, and error counts appear on that line and do not change the parent's decision. A nested record whose parent is missing is counted as a top-level call, and its result bytes join Context Load. Secret findings and matched warnings are deduped per session, root call id (the prefix before `:ptc:`), rule, and preview. Secret rows also keep `arg`/`result` and redacted/unredacted distinct. `--json` includes the same totals, plus `summary.nested`, `summary.nestedDenied`, `summary.nestedWarned`, `summary.nestedErrors`, `contextLoad.nestedResultBytes`, and `contextLoad.nestedCalls`. Human timestamps use the process local timezone. If the window has no session records, the header counts distinct `sessionId` values from `tool_call` records. The catalog-based `Context Budget` section is unchanged. Records without a `toolUseId` still report as separate calls.

`--redact-secrets` replaces matched secrets in inbound `tools/call` results with `[REDACTED:<ruleId>]` before the client sees them, and marks those findings as redacted.

On each completed `tools/list`, the ledger stores a catalog snapshot: tool name, serialized byte and character size, estimated tokens (`ceil(chars / 4)`), and duplicate names or descriptions. `report` treats a tool as bloated above 500 estimated tokens, and as unused when the latest catalog declares it and the selected window contains no calls. Reclaimable tokens are the unused schemas that would otherwise be sent every turn.

## What it doesn't do

- It is not an LLM gateway. Model traffic never passes through it.
- It is not a sandbox. The upstream server still runs with your user permissions. Policy can refuse a call; it cannot contain the process.
- It does not phone home. There is no cloud telemetry.
- It does not store raw tool arguments or raw secrets. With `recordMatchedArgs`, matched calls keep only a masked, truncated argument preview. Outward actions keep a redacted command preview so the report can list them.
- It does not rewrite the MCP handshake or hide protocol fields.

## Hosted / Team

The core stays MIT-licensed and self-hosted. A future team or hosted offering, if it exists, would focus on shared policy, long-term retention, and compliance export. Local audit, policy, secret detection, and context-budget reports remain in this repository.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
sh scripts/smoke-onboarding.sh
```

`npm ci` runs `prepare`, which builds `dist/`. Registry installs of the published tarball do not run `prepare`; that tarball already contains `dist/`.

## Releasing

1. Bump `version` in `package.json`, move the `[Unreleased]` changelog notes into that version, and merge to `main`.
2. Tag the merge commit `v<version>` and push the tag. The `release` workflow creates the GitHub Release and publishes to npm through Trusted Publishing (GitHub OIDC), with provenance; no `NPM_TOKEN` secret is used. If that `name@version` is already on npm, publish is skipped. Trusted Publishing is configured on npm for this repository and the `release.yml` workflow.
3. Manual publish fallback, from a clean checkout, with an npm account that uses web 2FA:

```bash
npm ci && npm test && npm publish --access public
```

`npm ci` must run first: npm reads and normalizes `bin` (`dist/cli.js`) before `prepublishOnly`, so `dist/` has to exist before `npm publish`. `prepare` builds `dist/` during `npm ci`. `prepublishOnly` typechecks and fails if `dist/cli.js` is missing or older than `src/` or `tsconfig.json`. npm staged publishing for a brand-new package creates a `0.0.0-stage` placeholder on the registry; that placeholder is not a real release.

## License

MIT. Copyright 2026 flyer103.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).
