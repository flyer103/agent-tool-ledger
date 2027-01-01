# agent-tool-ledger

Local stdio MCP proxy that audits every tool call, enforces a JSON policy, flags leaked secrets, and shows which tool schemas are wasting context.

```
agent-tool-ledger 0.2.0

window:   all time
server:   all
sessions: 2
ledger:   ~/.agent-tool-ledger/ledger.jsonl

Call Summary
  calls     8
  allowed   5
  denied    2
  warned    1
  errors    1
  latency   p50 0ms   p95 1ms

  top tools
  tool                         calls     p50  err deny
  mock/dangerous_tool              2     n/a    0    2
  mock/secret_tool                 2     0ms    0    0
  mock/used_tool                   2     1ms    0    0
  mock/error_tool                  1     1ms    1    0
  mock/warn_tool                   1     0ms    0    0

  sources
  wrap                             8

Secret Leak Findings
  direction rule                 preview                tool
  arg       aws_access_key_id    AKIA****MPLE           mock/used_tool
  result    github_token         ghp_****9f2a           mock/secret_tool
  arg       aws_access_key_id    AKIA****MPLE           mock/used_tool
  result    github_token         ghp_****9f2a           mock/secret_tool redacted

Matched Calls
  decision tool                         preview
  deny     mock/dangerous_tool
  warn     mock/warn_tool
  deny     mock/dangerous_tool

Context Load
  results   695 bytes   174 tok
  top tools
  tool                         calls    total     avg     max
  mock/dangerous_tool              2       60      30      30
  mock/secret_tool                 2       47      24      26
  mock/used_tool                   2       34      17      17
  mock/error_tool                  1       18      18      18
  mock/warn_tool                   1       17      17      17
  sessions
  7e7f94b3-f647-4b67-a15f-9...      108 tok
  bde2b5c8-ce8e-490c-b4cd-c...       68 tok
  heaviest calls
  2026-12-29 10:31:09  7e7f94b3-f647-4b67-a15f-966838bb2f87  mock/dangerous_tool  30 tok
  2026-12-29 10:31:09  bde2b5c8-ce8e-490c-b4cd-c68cef5041d4  mock/dangerous_tool  30 tok
  2026-12-29 10:31:09  7e7f94b3-f647-4b67-a15f-966838bb2f87  mock/secret_tool  26 tok
  2026-12-29 10:31:09  bde2b5c8-ce8e-490c-b4cd-c68cef5041d4  mock/secret_tool  21 tok
  2026-12-29 10:31:09  7e7f94b3-f647-4b67-a15f-966838bb2f87  mock/error_tool  18 tok

Context Budget
  mock  9 tools  762 tok/turn  reclaim 644 tok/turn
    bloated
      bloated_tool                    568 tok
    unused
      bloated_tool                    568 tok
      dup_a                            26 tok
      dup_b                            26 tok
      unused_tool                      24 tok
    duplicates
      description duplicate description for budget tests  →  dup_a, dup_b
```

That report is the output of `agent-tool-ledger report` after the end-to-end mock session in `test/e2e.test.ts`. Latency is near zero because the upstream server is a local subprocess.

```bash
npx -y agent-tool-ledger wrap -- npx -y @modelcontextprotocol/server-filesystem /path/to/allowed
```

Point your MCP client at `agent-tool-ledger wrap` and leave the upstream server command after `--`. The proxy speaks newline-delimited JSON-RPC 2.0 on stdio, so protocol versions, notifications, and custom fields pass through. Stdout is reserved for MCP frames. Diagnostics go to stderr and the ledger.

## Install

Requires Node.js 20 or newer. There are no runtime dependencies.

```bash
npm i -g agent-tool-ledger
agent-tool-ledger --version
```

Or run it without a global install:

```bash
npx -y agent-tool-ledger --help
```

## Quickstart

```bash
agent-tool-ledger init
agent-tool-ledger wrap --name filesystem --policy ./agent-tool-ledger.policy.json -- npx -y @modelcontextprotocol/server-filesystem "$PWD"
agent-tool-ledger report --since 24h
agent-tool-ledger report --json
```

Default ledger path: `~/.agent-tool-ledger/ledger.jsonl`. Override with `--ledger` or `AGENT_TOOL_LEDGER_PATH`.

## MCP client config

Replace the upstream command with a `wrap` invocation. Keep `--name` stable so reports group calls by server.

### Claude Code

`~/.claude.json` or the project `.mcp.json`:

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

### Cursor

`.cursor/mcp.json`:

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

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.filesystem]
command = "npx"
args = ["-y", "agent-tool-ledger", "wrap", "--name", "filesystem", "--policy", "./agent-tool-ledger.policy.json", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/Users/me/projects"]
```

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

On `PreToolUse`, a matching `deny` rule, or a secret in the tool input when `secretAction` is `deny` or `ask`, blocks the call. A matching `warn` rule, or a secret in the tool input when `secretAction` is `warn`, is allowed and written to the ledger as `decision: "warn"`. Claude Code `ask` returns `permissionDecision: "ask"`. Codex has no ask path, so ask becomes deny and the reason says so. On `PostToolUse`, the hook records duration and secret findings. `report` counts a call once when both `PreToolUse` and `PostToolUse` carry the same `tool_use_id` in the same session: it keeps the completion's duration and result size, and keeps warn, deny, and secret data from the earlier line. `--redact-secrets` asks the host to replace secrets in the tool result.

Hook-mode `durationMs` is `0` when the host does not send a duration. Claude Code documents `duration_ms` as optional on `PostToolUse`, and the dsh Claude Code and Codex bridges build `PostToolUse` payloads without that field. When every call in the selected window is from a hook source, `report` prints latency as `n/a (hook mode)` and shows average result tokens in the top-tools table.

Malformed stdin or a ledger write failure is logged to stderr and exits 0, so the host agent keeps running. Set `"failClosed": true` in the policy to deny instead. An unreadable or invalid policy is never silent: `hook` writes the validation error to stderr on every invocation and appends a `policy_error` ledger record. With `"failClosed": true` the tool call is denied and the validation error is the reason. With the default `"failClosed": false` the call is allowed so the host is not bricked, and `report` prints `⚠ policy invalid: ... — rules NOT enforced` at the top. A `hook` argument or usage error prints the message to stderr and exits 1, which Claude Code and Codex treat as a non-blocking hook error; exit 2 would block the tool call.

Hook ledger lines carry `"source": "hook:claude-code"` or `"source": "hook:codex"`. MCP `wrap` lines carry `"source": "wrap"`. `report` prints those counts.

### Claude Code

User-level `~/.claude/settings.json`:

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

Project-level `.claude/settings.json` can use the `init` default instead: `--policy ./agent-tool-ledger.policy.json`.

### Codex

User-level `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`):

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

A trusted project's `.codex/hooks.json` can use `--policy ./agent-tool-ledger.policy.json`. Codex requires you to review and trust a new hook with `/hooks` before it runs.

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

## Commands

```text
agent-tool-ledger wrap [--name <server>] [--policy <path>] [--ledger <path>] [--redact-secrets] -- <cmd> [args...]
agent-tool-ledger hook [--dialect claude-code|codex] [--host <name>] [--policy <path>] [--ledger <path>] [--redact-secrets]
agent-tool-ledger report [--ledger <path>] [--policy <path>] [--since <duration>] [--server <name>] [--json]
agent-tool-ledger init [--out <path>] [--force]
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

Rules are evaluated in order. The first match wins. `server` and `tool` are exact strings or globs (`fs_*`, `*_delete`). `argPatterns` are regular expressions matched against the serialized tool arguments; any one pattern is enough. Actions are `allow`, `deny`, `warn`, and `ask`.

The policy file is validated when it is loaded. Unknown keys at the top level or inside a rule are errors that name the field and its location, for example `policy.json: rules[2]: unknown field "patterns" (did you mean "argPatterns"?)`. `wrap` and `report --policy` print that error and exit non-zero. A misspelled `rules` key is rejected at load.

Optional policy fields: `secretAction` (`allow`, `warn`, `deny`, or `ask`; default `warn`) decides what a secret finding does, `failClosed` (default `false`) makes hook observation failures deny instead of exiting 0, and `recordMatchedArgs` (default `false`) stores a masked, truncated `argPreview` on a `tool_call` whose decision is not `allow` or that has secret findings.

On `deny`, the request is not forwarded. The client receives a JSON-RPC result with `isError: true` and a message of the form `Blocked by agent-tool-ledger policy (<rule>): <reason>`.

## What gets recorded

Each ledger line is a versioned JSON object: `session_start`, `tools_catalog`, `tool_call`, `session_end`, or `policy_error`. Records may include `source` (`wrap`, `hook:claude-code`, or `hook:codex`). A `policy_error` stores the validation message and no tool arguments or secrets.

A `tool_call` stores the timestamp, session, server, tool, decision, optional matched rule, duration, argument and result sizes, error flag, and secret findings. Findings keep a rule id, direction (`arg` or `result`), and a masked preview such as `ghp_****9f2a`. Raw secrets and raw arguments are not written unless `recordMatchedArgs` is enabled; then a matched call stores only a masked, truncated `argPreview` of the tool input (JSON-serialized, secret-scanner matches replaced by their masked previews, whitespace collapsed, at most 160 characters). Plain allowed calls never get that field.

When the selected window has `tool_call` records, `report` prints a `Context Load` section from top-level `resultBytes`: total result bytes and estimated tokens (`ceil(bytes / 4)`), the top 10 tools by total estimated tokens, the top 5 sessions, and the 5 heaviest single calls with a result (`resultBytes` > 0). Nested in-sandbox calls, whose `toolUseId` contains `:ptc:` (dsh `run_code` children such as `call_xx:ptc:1`), return to the sandbox rather than the model when the parent call is present. Their result bytes appear on one `nested` line and are excluded from estimated tokens. Call counts use one row per `sessionId` + `toolUseId`. Nested calls with a parent present are listed as `nested N in-sandbox, not counted in calls`; nested deny, warn, and error counts appear on that line and do not change the parent's decision. A nested record whose parent is missing is counted as a top-level call, and its result bytes join Context Load. Secret findings and matched warnings are deduped per session, root call id (the prefix before `:ptc:`), rule, and preview. Secret rows also keep `arg`/`result` and redacted/unredacted distinct. `--json` includes the same totals, plus `summary.nested`, `summary.nestedDenied`, `summary.nestedWarned`, `summary.nestedErrors`, `contextLoad.nestedResultBytes`, and `contextLoad.nestedCalls`. Human timestamps use the process local timezone. If the window has no session records, the header counts distinct `sessionId` values from `tool_call` records. The catalog-based `Context Budget` section is unchanged. Ledger JSONL is unchanged; records without a `toolUseId` still report as separate calls.

`--redact-secrets` replaces matched secrets in inbound `tools/call` results with `[REDACTED:<ruleId>]` before the client sees them, and marks those findings as redacted.

On each completed `tools/list`, the ledger stores a catalog snapshot: tool name, serialized byte and character size, estimated tokens (`ceil(chars / 4)`), and duplicate names or descriptions. `report` treats a tool as bloated above 500 estimated tokens, and as unused when the latest catalog declares it and the selected window contains no calls. Reclaimable tokens are the unused schemas that would otherwise be sent every turn.

## What it doesn't do

- It is not an LLM gateway. Model traffic never passes through it.
- It is not a sandbox. The upstream server still runs with your user permissions. Policy can refuse a call; it cannot contain the process.
- It does not phone home. There is no cloud telemetry.
- It does not store raw tool arguments or raw secrets. With `recordMatchedArgs`, matched calls keep only a masked, truncated argument preview.
- It does not rewrite the MCP handshake or hide protocol fields.

## Hosted / Team

The core stays MIT-licensed and self-hosted. A future team or hosted offering, if it exists, would focus on shared policy, long-term retention, and compliance export. Local audit, policy, secret detection, and context-budget reports remain in this repository.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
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
