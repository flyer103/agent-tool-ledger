# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2027-01-02

`report` lists hard-to-reverse outward actions. Policy rules can match those actions with `outward: true`. README includes a copy-paste fail-closed policy that asks before them. If the outward classifier throws, the hook writes a `policy_error` and can only keep or tighten an existing decision. Call Summary counts pending asks in `asked`.

### Added

- `report` prints an `Outward Actions` section when the window contains hard-to-reverse outward actions: `git push` (force, `--force-with-lease`, `+refspec`, combined short flags such as `-uf`, and default-branch state `yes`/`no`/`unknown`), tag push, `gh release create`, `npm`/`pnpm`/`yarn publish`, `docker push`, and `gh pr merge`. `--dry-run` / `--dry-run=true` and `git push` dry-run (`-n`, `-fn`, `--dry-run=true`) are omitted. Rows are chronological and show time, source, session, kind, policy decision (`ask -> approved` after an approved ask), and the redacted command text. Multiple outward actions in one command are listed separately. The section is omitted when the window has none. `--json` includes `outwardActions`. Detection is deterministic; `echo "git push"` is not a match. Subshells, `then`/`do`/`else`, `eval`, `$(...)`, and backticks are unwrapped.
- Policy rule field `outward` (boolean). When true, the rule matches only if that same classifier finds an outward action, so report and policy stay in one place. README includes a copy-paste policy that asks on those actions with `failClosed: true`.
- Call Summary and `--json` `summary.asked` count pending asks so allowed + asked + warned + denied equals calls. Suggestions do not describe an ask as blocked.
- If the outward classifier throws, `hook` writes a `policy_error` (`outward classifier failed: ...`). An existing deny or ask is kept. Only when no decision was made does `failClosed` decide: `true` denies PreToolUse and blocks PostToolUse; `false` allows the call and prints the failure to stderr. `report` says whether those calls were denied or allowed. The hook process catch also denies when `failClosed` is true.
- `npm` / `pnpm` / `yarn publish -n` is still classified as publish. Only `--dry-run` / `--dry-run=true` skip classification.

## [0.5.0] - 2027-01-02

### Added

- `report` prints a `Trends` section. With `--since`, it compares that window to the previous equal-length window: per-tool calls and result bytes (same top-level identity as Context Load, at most five rows, then `+N more`), result-byte regressions for tools that already ran in the previous window (at least 2× and at least 100 KiB more), new tools (listed only under `new`), and harnesses that wrote in the previous window and then stopped. Harness attribution prefers the record `host` field, then infers `dsh` from other records in the same session, then falls back to `server: dsh` or `source`. Human output uses names such as `Claude Code`, `Codex`, and `dsh`, and compact byte sizes; `--json` keeps raw bytes and machine keys. Deny, warn, and secret counts are one line. With no `--since`, the snapshot stays all time and Trends compares the last 24h with the 24h before. If the ledger has no records before the current window, Trends prints one line and skips deltas. If older records exist but the previous window is empty, Trends says `no records in previous <window> (<start> – <end>); earlier history exists from <historyStarts>` and prints the current-window tool table with no deltas, `new` list, or stopped-harness warnings. If history starts inside the previous window, Trends notes that the baseline is partial and still compares. `--json` includes the same `trends` object: `comparison` is `none` when the previous window has no records (even if older history exists), `partial` only when the previous window has some records but history starts inside it, or `full` otherwise, and `reason` is `null` when the comparison is `full`.
- Hook records store a `host` field (`claude-code`, `codex`, `dsh`, or another `--host` label). `doctor` last-write checks use the same attribution as Trends, so a dsh MCP call is not reported as Claude Code.

### Changed

- `doctor --json` last-write check ids are `ledger.claude-code` and `ledger.codex` instead of `ledger.hook:claude-code` and `ledger.hook:codex`. Human doctor output uses `Claude Code` and `Codex`.

### Fixed

- Trends no longer lists a newly seen tool as a regression just because its previous result bytes were 0.
- An empty previous window is no longer reported as `no data before <start> yet` when the ledger already has older records. Tools seen in the current window are not labeled `new` in that case, because they may have run before the gap.

## [0.4.0] - 2027-01-01

### Added

- `agent-tool-ledger doctor` checks configured Claude Code, Codex, and dsh hook commands, verifies the hook executable and referenced `cli.js` exist and that the ledger binary runs `--version`, compares dsh hook plugin exact peers to `dsh --version` when a dsh runtime is on `PATH` or at the macOS Desktop app CLI path, and prints the last ledger write time per harness. dsh records keep `source: hook:claude-code` and set `server` to `dsh`, so doctor reports those last writes separately from Claude Code. If `dsh-hooks.json` is configured and `dsh` cannot be found, doctor warns that the peer check was skipped. A `--version` failure names only the executable and probed script path, never other hook arguments. Each check is `ok`, `warn`, `fail`, or `skipped` (not installed), with a fix hint on failure. `--json` prints the same results. Exit 0 when every check is ok, warn, or skipped; non-zero when any check fails. No network, no MCP servers, no secrets. Known limit: dsh MCP tool calls keep the MCP server name in `server`, so a dsh session that only called MCP tools can still look like Claude Code (`hook:claude-code`).

### Changed

- README maintainer measurement wording states ledger totals recorded from 2026-12-29 to 2026-12-31, with nested calls and nested result bytes listed separately from the 3435 top-level calls and the 17,576,391-byte Context Load.

### Fixed

- Piping CLI output into a consumer that closes early (`setup claude-code | head -2`, `report | head -3`) no longer prints an unhandled `EPIPE` stack trace. `EPIPE` and `EIO` on stdout or stderr are handled once at the process boundary; the process exits 141 with empty stderr. Other write errors still surface.

## [0.3.0] - 2027-01-01

### Added

- `report` ends with a `Suggestions` section. Each line names a concrete tool and the number behind it, then says what to do. Rules use data the report already computes: invalid policy, secret findings, nested errors, policy warn/deny matches, a single result of at least 32 KiB, and a tool that holds at least 40% of Context Load once that load is at least 1000 estimated tokens. Policy-match lines name the recorded rule id and count. Nested-error lines name the parent tool when the parent call is present. Unredacted-secret lines say to add `--redact-secrets` to the hook command. At most 5 suggestions, ordered by impact. When nothing is actionable the section prints one `none` line. `--json` includes the same `suggestions` array. Deterministic; no LLM calls and no network.
- README first screen: one-sentence value prop, `npm i -g agent-tool-ledger`, a vhs demo of install → record → report against a synthetic fixture, and copy-paste Claude Code, Codex, and Cursor/MCP snippets. The maintainer measurement is stated as ledger totals recorded from 2026-12-29 to 2026-12-31.
- `agent-tool-ledger setup claude-code|codex` writes the home policy if missing and merges the user-level hook config. Empty `~/.claude` and `~/.codex` directories are created. The written policy is the same starter policy as `init`. `scripts/smoke-onboarding.sh` packs the tarball, installs it into an empty HOME, runs setup, asserts that a Claude Code `Bash` `rm -rf /tmp/x` PreToolUse is denied, and replays documented Claude Code and Codex hook payloads.

## [0.2.2] - 2027-01-01

### Fixed

- The starter policy rule `deny-destructive-shell` written by `init` matched only tool names containing lowercase `shell` (`*shell*`). Claude Code sends `Bash` and dsh sends `bash`, so `rm -rf` and the other destructive patterns on those tools were allowed. A fresh `init` policy now lists the built-in shell tool names of each supported client: `*shell*` (MCP tools such as `shell`), Claude Code `Bash`, `PowerShell`, and `Monitor`, dsh `bash`, Codex hook name `Bash` plus the internal names `exec_command`, `local_shell`, and `shell_command`, and Cursor `Shell` and `run_terminal_cmd`. Rule `tool` may now be a string (unchanged case-sensitive glob) or a non-empty array of those strings; a list matches when any entry matches. Existing user-written string rules keep the previous matching behavior.

  Policy files written by 0.2.2 `init` (array `tool`) require agent-tool-ledger >= 0.2.2; older versions reject the file and enforce no rules. Existing policy files generated by older `init` still load. `wrap`, `hook`, and `report --policy` print one warning when the file still contains the unmodified old starter rule:

  `rule deny-destructive-shell still uses tool "*shell*", which does not match Claude Code Bash or dsh bash, so destructive commands from those tools are allowed.`

  To update an existing file, change that rule from:

  ```json
  "tool": "*shell*"
  ```

  to:

  ```json
  "tool": ["*shell*", "Bash", "bash", "exec_command", "local_shell", "shell_command", "Shell", "run_terminal_cmd", "PowerShell", "Monitor"]
  ```

  If the file is still the unmodified starter policy, `agent-tool-ledger init --out <path> --force` rewrites it. `--force` overwrites the whole file, so do not use it after hand edits.

## [0.2.1] - 2027-01-01

### Changed

- `prepare` runs `npm run build` on `npm ci` / `npm install` in the repo, so `dist/cli.js` exists before `npm publish` reads the `bin` field. `prepublishOnly` typechecks and fails if `dist/cli.js` is missing or stale, instead of building after npm has already normalized the manifest.
- The `bin` path is `dist/cli.js`, matching npm's normalized form, so publish does not rewrite `./dist/cli.js`.
- README documents the tag release flow, manual `npm publish --access public` with web 2FA, and the `0.0.0-stage` placeholder created by npm staged publishing for a brand-new package.

### Fixed

- Tag-push release runs fail when `NPM_TOKEN` is missing instead of skipping npm publish and exiting 0. If that package version is already on npm, publish is still skipped with a notice.
- `report` counts a hook call once per `sessionId` + `toolUseId`, merging `PreToolUse` and `PostToolUse` lines. The completion keeps duration and result bytes; warn, deny, matched-rule, argument preview, and secret findings from the earlier line are preserved. Records without a `toolUseId` stay separate, so older ledgers still report.
- `Context Load` counts top-level tool results. Nested in-sandbox calls (`toolUseId` contains `:ptc:`, as in dsh `run_code`) whose parent is present are excluded from estimated tokens and shown as one `nested` byte line. A nested record whose parent is missing is counted as a top-level call, and its result bytes join Context Load. `summary.nested` and `contextLoad.nestedCalls` count the same nested calls. `--json` adds `summary.nested`, `summary.nestedDenied`, `summary.nestedWarned`, `summary.nestedErrors`, `contextLoad.nestedResultBytes`, and `contextLoad.nestedCalls`.
- Secret findings and matched warn/deny/ask rows are deduped per session, root call id (the `toolUseId` prefix before `:ptc:`), rule, and preview. Secret rows also keep direction (`arg`/`result`) and redaction state distinct, so an unredacted argument leak is not hidden by a redacted result of the same secret. Distinct secrets and rules stay distinct. Nested deny, warn, and error stay on the nested line (`nested N in-sandbox, not counted in calls`) and do not rewrite the parent call's decision.

## [0.2.0] - 2027-01-01

First npm release. 0.1.0 was tagged on GitHub but never published to npm.

### Added

- `agent-tool-ledger hook` reads one Claude Code or Codex hook event on stdin, applies the existing policy and secret scanner, and appends ledger records tagged `hook:claude-code` or `hook:codex`.
- Dialect auto-detect from `turn_id` or a null `transcript_path`, with `--dialect claude-code|codex` to force a host.
- Policy `ask` (Claude Code permission prompt; Codex and `wrap` degrade ask to deny), `secretAction`, and `failClosed`.
- `report` prints per-source call counts so hook traffic is visible next to MCP `wrap` sessions.
- `hook --host <name>` records built-in tools under that server label. The default remains the dialect name. `mcp__<server>__<tool>` names still use the MCP server, and `source` stays `hook:<dialect>`. `--host` must be a non-empty name with no whitespace.
- `report` prints a `Context Load` section (human and `--json`) from `tool_call` `resultBytes`: total result bytes and estimated tokens (`ceil(bytes / 4)`), per-tool calls / total / avg / max estimated tokens (top 10), per-session totals (top 5), and the 5 heaviest calls with a result (`resultBytes` > 0). The catalog-based `Context Budget` section is unchanged.
- Policy field `recordMatchedArgs` (boolean, default `false`). When true, a `tool_call` whose decision is not `allow`, or that has secret findings, stores `argPreview`: JSON-serialized tool input with secret-scanner matches replaced by masked previews, whitespace collapsed, truncated to 160 characters. `report` lists warn/deny/ask rows and secret rows with that preview.
- `report --policy <path>` validates a policy file before printing the ledger report.
- Ledger record type `policy_error` stores a policy validation message with no tool arguments or secrets.

### Changed

- Hook docs use `$HOME/.agent-tool-ledger/policy.json` in user-level Claude Code, Codex, and dsh configs. Project-relative policy paths stay limited to project-level configs. The dsh example uses an absolute `configPath`, records the confirmed `dsh plugin` install commands, and notes that dsh does not apply `updatedToolOutput` and that hook `durationMs` is `0` when the host omits a duration.
- README documents the dsh Desktop hook setup verified on dsh `0.4.0-rc.1` on macOS on 2026-12-29: home policy, absolute-path `dsh-hooks.json` with `--host dsh`, the required `dsh-hook-protocol` peer, the `cordis.patch.yml` mount plus sandbox writable root, and quit-and-reopen verification. The notes that dsh does not apply `updatedToolOutput` and that hook `durationMs` is `0` remain.
- When every call in the selected window is from a hook source, `report` prints latency as `n/a (hook mode)` and replaces the top-tools `p50` column with `avg tok`.
- Human `report` timestamps use the process local timezone in `YYYY-MM-DD HH:MM:SS` form. Ledger JSONL and `--json` stay ISO UTC.
- When the selected window has no session records, `report` counts distinct `sessionId` values from `tool_call` records.
- README notes that after a dsh upgrade the bridge packages can stay pinned to the previous version, so step 3 must be rerun with the new version or the ledger can stop recording while dsh keeps working.
- Policy files are validated strictly at load. Unknown keys at the top level or inside a rule are errors that name the field and location, with a did-you-mean suggestion when a known key is close. `wrap` and `report --policy` print the error and exit non-zero.

### Fixed

- A misspelled top-level `rules` key, or `patterns` instead of `argPatterns`, is rejected instead of silently disabling deny rules or allowing every call to a tool.
- `hook` never ignores an invalid policy: `"failClosed": true` denies the call with the validation error as the reason; the default fail-open path still allows the call, writes the error to stderr every time, and appends a `policy_error` ledger record so `report` prints `⚠ policy invalid: ... — rules NOT enforced`.
- Hook `PreToolUse` now writes a `tool_call` ledger line with decision `warn` for a matching warn rule or for `secretAction: warn` with an argument finding. `report` counts that call once when the matching `PostToolUse` arrives.
- `hook` argument and usage errors now exit 1 instead of 2. Claude Code and Codex treat exit 2 as BLOCK, so a typo such as a bad `--dialect` or `--host` no longer denies every tool call. `wrap`, `report`, and `init` usage errors still exit 2.

## [0.1.0] - 2026-12-28

### Added

- Transparent newline-delimited JSON-RPC 2.0 stdio proxy (`agent-tool-ledger wrap`) that forwards MCP frames to an upstream server without re-registering the protocol.
- Immutable JSONL audit ledger at `~/.agent-tool-ledger/ledger.jsonl`, overridable with `--ledger` or `AGENT_TOOL_LEDGER_PATH`.
- Policy engine with `defaultAction`, ordered rules, server/tool globs, and argument regexes. Denied `tools/call` requests are not forwarded and return an MCP `isError` result.
- Bidirectional secret-leak detection for common credential formats, with masked previews in the ledger and optional `--redact-secrets` rewriting of inbound tool results.
- Context-budget snapshots from `tools/list`, including schema size, estimated tokens, duplicate detection, bloated tools, and unused-tool reclaim estimates.
- `report` (human and `--json`), `init`, `--help`, and `--version`.
- MIT license. Zero runtime dependencies.

[0.6.0]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.6.0
[0.5.0]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.5.0
[0.4.0]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.4.0
[0.3.0]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.3.0
[0.2.2]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.2.2
[0.2.1]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.2.1
[0.2.0]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.2.0
[0.1.0]: https://github.com/flyer103/agent-tool-ledger/releases/tag/v0.1.0
