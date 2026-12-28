# agent-tool-ledger

[![CI](https://github.com/flyer103/agent-tool-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/flyer103/agent-tool-ledger/actions/workflows/ci.yml)

Audit every MCP tool call, block the dangerous ones, and catch secret leaks. A local stdio proxy with no extra infrastructure.

```text
$ agent-tool-ledger proxy --name demo --policy ./agent-tool-ledger.yaml --redact-secrets -- node test/fixtures/mock-mcp-server.mjs

[agent-tool-ledger] proxy server=demo command=node ledger=~/.agent-tool-ledger/ledger.jsonl policy=./agent-tool-ledger.yaml redact=true
[agent-tool-ledger] deny server=demo tool=danger outcome=blocked rule=deny-danger leaks=none
[agent-tool-ledger] confirm server=demo tool=ship_it outcome=blocked rule=confirm-ship leaks=none
[agent-tool-ledger] tools/list server=demo tools=6 schemaTokens=1166
[agent-tool-ledger] allow server=demo tool=echo outcome=forwarded rule=- latencyMs=2 leaks=none redacted=false
[agent-tool-ledger] allow server=demo tool=leak outcome=forwarded rule=- latencyMs=8 leaks=anthropic_api_key,aws_access_key_id,aws_secret_access_key,bearer_token,generic_secret,github_token,jwt,openai_api_key,private_key,xai_api_key redacted=true
```

```text
$ agent-tool-ledger report --since 7d

agent-tool-ledger report
ledger: ~/.agent-tool-ledger/ledger.jsonl
window: 7d (since 2026-12-21T15:46:14.797Z)
server: all

calls: 4
effects: allow 2, deny 1, confirm 1
outcomes: forwarded 2, blocked 2
confirmations: approved 0, blocked 1
secret leak alerts: 1
proxy sessions: 1

top tools by calls
  tool                    calls    avg ms    p95 ms
  demo/leak                   1         8         8
  demo/echo                   1         2         2
  demo/danger                 1         -         -
  demo/ship_it                1         -         -

top tools by avg latency
  forwarded calls only
  tool                    calls    avg ms    p95 ms
  demo/leak                   1         8         8
  demo/echo                   1         2         2

secret leak alerts
  2026-12-28T15:46:14.446Z  demo/leak  result: anthropic_api_key x1, aws_access_key_id x1, github_token x1, openai_api_key x1, private_key x1, ...  redacted

MCP context budget
  tokens ≈ ceil(utf-8 bytes of each tool definition / 4)
  verbose ≥ 800 tokens
  schemas: latest tools/list per server (not limited by --since)
  demo  tools 6  tokens 1,166  verbose 1  unused 2

flagged
  demo/verbose_unused  1,029 tok  verbose, unused
  demo/quiet_unused  26 tok  unused
```

Those numbers are from a real run against `test/fixtures/mock-mcp-server.mjs`. Latency varies. The leak line above is shortened; the tool prints every type it found. Diagnostics go to stderr. Stdout stays MCP JSON-RPC only.

## Quickstart

```bash
npx -y agent-tool-ledger init && npx -y agent-tool-ledger proxy --name filesystem --policy ./agent-tool-ledger.yaml --redact-secrets -- npx -y @modelcontextprotocol/server-filesystem .
```

From a checkout of this repo, before the package is on npm:

```bash
npm ci && npm run build && node dist/cli.js init
```

Then use `node dist/cli.js` wherever the snippets say `npx -y agent-tool-ledger`.

## Client config

Put the proxy in front of the server command. The proxy's stdout is the MCP stream.

Claude Code (`.mcp.json`):

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": [
        "-y",
        "agent-tool-ledger",
        "proxy",
        "--name",
        "filesystem",
        "--policy",
        "./agent-tool-ledger.yaml",
        "--redact-secrets",
        "--",
        "npx",
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "."
      ]
    }
  }
}
```

Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": [
        "-y",
        "agent-tool-ledger",
        "proxy",
        "--name",
        "filesystem",
        "--policy",
        "./agent-tool-ledger.yaml",
        "--redact-secrets",
        "--",
        "npx",
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "${workspaceFolder}"
      ]
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.filesystem]
command = "npx"
args = ["-y", "agent-tool-ledger", "proxy", "--name", "filesystem", "--policy", "./agent-tool-ledger.yaml", "--redact-secrets", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "."]
```

## Policy

`agent-tool-ledger init` writes `agent-tool-ledger.yaml`. The default effect is `allow`. The first matching rule wins, so put narrow `deny` rules above broad `allow` rules.

```yaml
version: 1
default: allow
rules:
  - id: deny-danger
    effect: deny
    tool: danger
    reason: dangerous tool
  - id: confirm-ship
    effect: confirm
    tool: ship_it
    reason: needs a human
```

Tool and server patterns are exact (`read_file`), glob (`write_*`, `*`), or `regex:^get_`. Globs match the whole string. `regex:` is an unanchored search. Argument matchers (`regex`, `contains`, `equals`, `glob`) are AND-ed and read dot paths such as `options.flag`. Restart the proxy after editing the file. v0.1 does not hot-reload.

A `deny` rule is not forwarded. The client receives an MCP tool error (`isError: true`) that names the rule. Approvals cannot override it.

## Confirmation

Stdin is the MCP transport, so the proxy never prompts there. With the default `--confirm-tty false`, a `confirm` rule denies the call and the tool error tells you how to allow it:

- `--approve server/tool` for this process (repeatable)
- `AGENT_TOOL_LEDGER_APPROVE=server/tool,server/tool`
- an `approvals:` entry in the policy file (exact server and tool, optional `expires`)

`--confirm-tty true` asks on `/dev/tty` and denies on timeout, `no`, or a missing terminal. That is opt-in so a client subprocess cannot take a keystroke from your shell. Approvals satisfy `confirm` only.

## Secrets

Responses, and tool arguments by default, are scanned for AWS keys, GitHub tokens, OpenAI, Anthropic, and xAI API keys, PEM private keys, Bearer tokens, JWTs, and generic `key=value` assignments. The ledger stores the type, location (`arguments` or `result`), and count. It does not store the secret, the arguments, or the result text. `--redact-secrets` replaces matches in the result sent back to the client with `[REDACTED:<type>]`. Argument values are still forwarded to the upstream server so the tool can run. Server stderr is passed through and is not scanned.

## Report and context budget

```bash
agent-tool-ledger report --since 7d --server filesystem --format text
```

`--since` accepts `30m`, `24h`, `7d`, `2w`, or an ISO date. `--format json` prints the same summary for scripts. Call counts honor `--since`. Schema snapshots use the latest `tools/list` for each server even when that list is older than the window, so a long-lived server still shows a budget.

Estimated tokens are `ceil(UTF-8 bytes of the tool definition / 4)`. This is a budget proxy, not a model tokenizer. A tool at or above 800 tokens is flagged verbose. A tool with no calls in the window is flagged unused.

## Development

Requires Node.js 20+.

```bash
npm ci
npm test
```

`npm test` builds `dist/`, then runs unit tests and an end-to-end proxy against the mock stdio server. CI runs build, typecheck, lint, and tests on Node 20 and 22.

## Scope / What v0.1 does not do

- HTTP, SSE, or streamable-HTTP MCP transports. Stdio only.
- A hosted multi-user service, accounts, or a team dashboard.
- Semantic or model-based judgment of arguments. Rules are declarative.
- A guarantee that every secret is caught. The scanner is a pattern list, not a DLP product.
- Schema editing or context compression. The budget report only measures and flags.
- A confirmation prompt inside the MCP client's own UI.
- Scrubbing the upstream server's stderr.
- Hot-reload of the policy file.
- Replacing authorization that the upstream server should enforce itself.

## Hosted / Team Audit

v0.1 is local and single-user. The ledger stays on the machine that runs the proxy, and the process does not phone home. A shared ledger, a review queue for `confirm`, and team-wide leak alerts would be a separate hosted surface. This repository does not include that service.

## License

Apache-2.0. See [LICENSE](LICENSE). The day-0 bet and the kill criteria are in [HYPOTHESIS.md](HYPOTHESIS.md).
