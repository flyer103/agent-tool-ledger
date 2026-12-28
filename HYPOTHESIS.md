# Day-0 hypothesis

Developers who already run MCP servers in Claude Code, Cursor, or Codex will put a stdio proxy in front of a server when the cost is one config edit. They will leave it there if the first real session produces at least one of these:

- a policy block they agree with,
- a secret redacted before it was handed back to the model,
- a context-budget number that makes them delete or trim a tool.

That is the bet for v0.1. The artifact that has to be true is a local JSONL ledger plus a report that changes a concrete decision: a rule added, a tool removed, or a secret rotated.

## What we will not count

- GitHub stars, clones, or npm download totals
- How many example rules ship in the starter policy
- Microbenchmarks of the proxy

Those can move while nobody keeps the proxy in a live client config.

## 7-day fast-fail

Any one of these fails the bet. Fix the wedge before adding features.

1. A developer who already has an MCP server can wrap it and see a `tools/list` plus a real `tools/call` in `report`, using only the README. If the author has to explain a step that is not in the README, the README fails.
2. Dogfood on at least two of Claude Code, Cursor, and Codex completes a normal tool call with no client error. A protocol break is a product failure.
3. On a ledger from real work, `report` shows a non-zero context budget and either an unused tool, a deny, a leak alert, or a latency figure the developer did not already have. A week of real use that produces only zeros and no decision means the report is the wrong surface.

## 14-day fast-fail

1. At least one policy file outside this repository is edited by hand to add a `deny` or `confirm` rule that then blocks or gates a call. If every real config stays on `default: allow` and never gains a rule, the policy language is not earning its place.
2. No matched secret substring is written to a ledger. One confirmed plaintext secret in a ledger file fails the audit claim.
3. Kill criterion: if the only process still running the proxy is a demo, stop feature work and rewrite installation. Do not add HTTP transport, a hosted service, or more detectors until a second real config exists.

Continue only if the 7-day checks hold and, by day 14, either a hand-written rule has fired or a second real config is still running. Otherwise narrow the scope.

## Reusable strategy

Use this shape for the next tool, not a larger platform:

- Attach to one boundary the user already configures. Here that boundary is the MCP stdio command.
- Ship the smallest loop that leaves a local artifact they can re-read. Here that artifact is the JSONL ledger and `report`.
- Write the non-goals on day 0 so the project cannot pretend to be a platform.
- Pre-commit the kill criterion in public. Vanity metrics do not extend the bet.
