import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReport, formatLocalTimestamp, formatReport, percentile } from "../src/report.js";
import type { LedgerRecord, ToolCallRecord, ToolsCatalogRecord } from "../src/types.js";

function call(partial: Partial<ToolCallRecord> & Pick<ToolCallRecord, "tool" | "ts">): ToolCallRecord {
  return {
    v: 1,
    type: "tool_call",
    sessionId: "s1",
    server: "fs",
    decision: "allow",
    durationMs: 10,
    argBytes: 8,
    resultBytes: 8,
    isError: false,
    secretFindings: [],
    ...partial,
  };
}

test("percentile uses nearest rank", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50), 50);
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 100);
  assert.equal(percentile([5, 15], 50), 5);
  assert.equal(percentile([5, 15], 95), 15);
});

test("report aggregates calls, secrets, unused tools, and bloated schemas", () => {
  const catalog: ToolsCatalogRecord = {
    v: 1,
    type: "tools_catalog",
    ts: "2026-12-28T10:00:00.000Z",
    sessionId: "s1",
    server: "fs",
    tools: [
      { name: "read_file", bytes: 40, chars: 40, estTokens: 10 },
      { name: "unused_tool", bytes: 80, chars: 80, estTokens: 20 },
      { name: "bloated_tool", bytes: 2400, chars: 2400, estTokens: 600 },
    ],
    duplicates: [{ kind: "description", value: "same", tools: ["read_file", "unused_tool"] }],
    totalEstTokens: 630,
    totalBytes: 2520,
  };
  const records: LedgerRecord[] = [
    {
      v: 1,
      type: "session_start",
      ts: "2026-12-28T09:00:00.000Z",
      sessionId: "s1",
      server: "fs",
      command: "node",
      redactSecrets: false,
    },
    catalog,
    call({ tool: "read_file", ts: "2026-12-28T10:00:01.000Z", durationMs: 10 }),
    call({ tool: "read_file", ts: "2026-12-28T10:00:02.000Z", durationMs: 30 }),
    call({
      tool: "read_file",
      ts: "2026-12-28T10:00:03.000Z",
      durationMs: 50,
      isError: true,
    }),
    call({
      tool: "delete_file",
      ts: "2026-12-28T10:00:04.000Z",
      decision: "deny",
      matchedRule: "no-delete",
      durationMs: 1,
      isError: true,
    }),
    call({
      tool: "read_file",
      ts: "2026-12-28T10:00:05.000Z",
      decision: "warn",
      durationMs: 20,
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****9f2a", redacted: true }],
    }),
    call({ tool: "old", ts: "2026-12-27T10:00:00.000Z", server: "fs" }),
  ];

  const now = Date.parse("2026-12-28T12:00:00.000Z");
  const report = buildReport(records, { since: "24h", now });
  assert.equal(report.summary.sessions, 1);
  assert.equal(report.summary.total, 5);
  assert.equal(report.summary.allowed, 3);
  assert.equal(report.summary.denied, 1);
  assert.equal(report.summary.warned, 1);
  assert.equal(report.summary.errors, 1);
  assert.equal(report.summary.latencyMs.p50, 20);
  assert.equal(report.summary.latencyMs.p95, 50);
  assert.equal(report.summary.topTools[0]?.tool, "read_file");
  assert.equal(report.summary.topTools[0]?.count, 4);
  assert.equal(report.secrets.length, 1);
  assert.equal(report.secrets[0]?.preview, "ghp_****9f2a");
  assert.equal(report.secrets[0]?.redacted, true);

  const context = report.context[0];
  assert.equal(context?.toolCount, 3);
  assert.equal(context?.schemaTokensPerTurn, 630);
  assert.deepEqual(
    context?.bloated.map((tool) => tool.name),
    ["bloated_tool"],
  );
  assert.deepEqual(
    context?.unused.map((tool) => tool.name),
    ["bloated_tool", "unused_tool"],
  );
  assert.equal(context?.reclaimableTokens, 620);
  assert.equal(context?.duplicates.length, 1);

  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /Call Summary/);
  assert.match(text, /Secret Leak Findings/);
  assert.match(text, /Context Budget/);
  assert.match(text, /bloated_tool/);
  assert.match(text, /unused_tool/);
  assert.match(text, /ghp_\*\*\*\*9f2a/);
  assert.match(text, /p50/);
  assert.match(text, /p95/);
  assert.match(text, /reclaim 620 tok\/turn/);
});

test("hook PreToolUse warn and PostToolUse for the same toolUseId count as one call", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "Bash",
      ts: "2026-12-28T10:00:01.000Z",
      server: "claude-code",
      decision: "warn",
      durationMs: 0,
      resultBytes: 0,
      source: "hook:claude-code",
      toolUseId: "toolu_01WARN",
      matchedRule: "warn-rm",
    }),
    call({
      tool: "Bash",
      ts: "2026-12-28T10:00:02.000Z",
      server: "claude-code",
      decision: "warn",
      durationMs: 8,
      source: "hook:claude-code",
      toolUseId: "toolu_01WARN",
      matchedRule: "warn-rm",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.warned, 1);
  assert.equal(report.summary.latencyMs.p50, 8);
});

test("hook-mode report shows Context Load, n/a latency, and matched arg previews", () => {
  const records: LedgerRecord[] = [
    {
      v: 1,
      type: "session_start",
      ts: "2026-12-29T09:00:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      command: "hook",
      redactSecrets: false,
      source: "hook:claude-code",
    },
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      durationMs: 0,
      resultBytes: 400,
      source: "hook:claude-code",
    }),
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:02.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      durationMs: 0,
      resultBytes: 80,
      source: "hook:claude-code",
    }),
    call({
      tool: "cordis_inspect",
      ts: "2026-12-29T10:00:03.000Z",
      sessionId: "dsh-b",
      server: "dsh",
      durationMs: 0,
      resultBytes: 2520,
      source: "hook:claude-code",
    }),
    call({
      tool: "read",
      ts: "2026-12-29T10:00:04.000Z",
      sessionId: "dsh-b",
      server: "dsh",
      durationMs: 0,
      resultBytes: 8,
      source: "hook:claude-code",
    }),
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:05.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-rm",
      durationMs: 0,
      resultBytes: 12,
      source: "hook:claude-code",
      argPreview: '{"command":"rm -rf /tmp/build"}',
    }),
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:06.000Z",
      sessionId: "dsh-b",
      server: "dsh",
      decision: "deny",
      matchedRule: "deny-force",
      durationMs: 0,
      resultBytes: 0,
      isError: true,
      source: "hook:claude-code",
      argPreview: '{"command":"rm -rf /"}',
    }),
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:07.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      durationMs: 0,
      resultBytes: 16,
      source: "hook:claude-code",
      secretFindings: [{ ruleId: "jwt", direction: "arg", preview: "eyJ****ssw5c" }],
      argPreview: '{"command":"curl -H Authorization: eyJ****ssw5c"}',
    }),
  ];

  const report = buildReport(records);
  assert.equal(report.summary.hookMode, true);
  assert.equal(report.summary.total, 7);
  assert.equal(report.context.length, 0);
  assert.ok(report.contextLoad);
  assert.equal(report.contextLoad?.resultBytes, 400 + 80 + 2520 + 8 + 12 + 0 + 16);
  assert.equal(report.contextLoad?.estTokens, Math.ceil((400 + 80 + 2520 + 8 + 12 + 0 + 16) / 4));
  assert.equal(report.contextLoad?.tools[0]?.tool, "cordis_inspect");
  assert.equal(report.contextLoad?.tools[0]?.calls, 1);
  assert.equal(report.contextLoad?.tools[0]?.totalEstTokens, 630);
  assert.equal(report.contextLoad?.tools[0]?.avgEstTokens, 630);
  assert.equal(report.contextLoad?.tools[0]?.maxEstTokens, 630);
  const bashLoad = report.contextLoad?.tools.find((tool) => tool.tool === "bash");
  assert.equal(bashLoad?.calls, 5);
  assert.equal(bashLoad?.totalEstTokens, 100 + 20 + 3 + 0 + 4);
  assert.equal(bashLoad?.maxEstTokens, 100);
  assert.equal(report.contextLoad?.sessions[0]?.sessionId, "dsh-b");
  assert.equal(report.contextLoad?.sessions[0]?.estTokens, 630 + 2);
  assert.equal(report.contextLoad?.heaviest[0]?.tool, "cordis_inspect");
  assert.equal(report.contextLoad?.heaviest[0]?.estTokens, 630);
  assert.equal(report.contextLoad?.heaviest[0]?.sessionId, "dsh-b");
  assert.equal(report.matched.length, 2);
  assert.equal(report.matched[0]?.argPreview, '{"command":"rm -rf /tmp/build"}');
  assert.equal(report.secrets[0]?.argPreview, '{"command":"curl -H Authorization: eyJ****ssw5c"}');

  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /latency   n\/a \(hook mode\)/);
  assert.equal(text.includes("p50 0ms"), false);
  assert.match(text, /avg tok/);
  assert.match(text, /Context Load/);
  assert.match(text, /results   3036 bytes   759 tok/);
  assert.match(text, /dsh\/cordis_inspect/);
  assert.match(text, /630/);
  assert.match(text, /Matched Calls/);
  assert.match(text, /rm -rf \/tmp\/build/);
  assert.match(text, /eyJ\*\*\*\*ssw5c/);
  assert.match(text, /Context Budget/);
  assert.match(text, /none/);
});

test("wrap windows keep p50 latency and still report Context Load", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2026-12-28T10:00:01.000Z", durationMs: 10, resultBytes: 40, source: "wrap" }),
    call({ tool: "read_file", ts: "2026-12-28T10:00:02.000Z", durationMs: 30, resultBytes: 80, source: "wrap" }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.hookMode, false);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /p50/);
  assert.match(text, /p95/);
  assert.equal(text.includes("n/a (hook mode)"), false);
  assert.match(text, /Context Load/);
  assert.equal(report.contextLoad?.resultBytes, 120);
  assert.equal(report.contextLoad?.estTokens, 30);
});

test("human report timestamps use the process local timezone", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    assert.equal(formatLocalTimestamp("2026-12-29T10:32:57.000Z"), "2026-12-29 18:32:57");
    const report = buildReport([
      call({
        tool: "bash",
        ts: "2026-12-29T10:32:57.000Z",
        sessionId: "dsh-a",
        server: "dsh",
        resultBytes: 400,
        source: "hook:claude-code",
      }),
    ]);
    assert.equal(report.contextLoad?.heaviest[0]?.ts, "2026-12-29T10:32:57.000Z");
    const text = formatReport(report, "/tmp/ledger.jsonl");
    assert.match(text, /2026-12-29 18:32:57/);
    assert.equal(text.includes("2026-12-29T10:32:57.000Z"), false);
    assert.equal(text.includes("2026-12-29T10:32:57Z"), false);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("hook windows count distinct tool_call sessions when no session records exist", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      source: "hook:claude-code",
    }),
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:02.000Z",
      sessionId: "dsh-b",
      server: "dsh",
      source: "hook:claude-code",
    }),
    call({
      tool: "read",
      ts: "2026-12-29T10:00:03.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      source: "hook:claude-code",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.sessions, 2);
  assert.match(formatReport(report, "/tmp/ledger.jsonl"), /sessions: 2/);
});

test("heaviest Context Load calls skip resultBytes 0", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      resultBytes: 0,
      source: "hook:claude-code",
      toolUseId: "toolu_pre",
    }),
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:02.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 80,
      source: "hook:claude-code",
    }),
    call({
      tool: "cordis_inspect",
      ts: "2026-12-29T10:00:03.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 400,
      source: "hook:claude-code",
    }),
  ];
  const report = buildReport(records);
  assert.deepEqual(
    report.contextLoad?.heaviest.map((row) => row.tool),
    ["cordis_inspect", "bash"],
  );
  assert.equal(
    report.contextLoad?.heaviest.some((row) => row.estTokens === 0),
    false,
  );
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /heaviest calls/);
  assert.equal(text.includes(" 0 tok"), false);
});

test("PreToolUse warn data survives when PostToolUse omits it", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-30T10:00:01.000Z",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-rm",
      durationMs: 0,
      resultBytes: 0,
      source: "hook:claude-code",
      toolUseId: "call_warn",
      argPreview: '{"command":"rm -rf /tmp/x"}',
      secretFindings: [{ ruleId: "github_token", direction: "arg", preview: "ghp_****9f2a" }],
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:00:02.000Z",
      server: "dsh",
      decision: "allow",
      durationMs: 9,
      resultBytes: 120,
      source: "hook:claude-code",
      toolUseId: "call_warn",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.warned, 1);
  assert.equal(report.summary.allowed, 0);
  assert.equal(report.summary.latencyMs.p50, 9);
  assert.equal(report.contextLoad?.resultBytes, 120);
  assert.equal(report.matched[0]?.matchedRule, "warn-rm");
  assert.equal(report.matched[0]?.argPreview, '{"command":"rm -rf /tmp/x"}');
  assert.equal(report.secrets.length, 1);
  assert.equal(report.secrets[0]?.preview, "ghp_****9f2a");
});

test("records without toolUseId stay separate and sessions do not share ids", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-30T10:00:01.000Z",
      sessionId: "s1",
      server: "dsh",
      resultBytes: 10,
      source: "hook:claude-code",
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:00:02.000Z",
      sessionId: "s1",
      server: "dsh",
      resultBytes: 20,
      source: "hook:claude-code",
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:00:03.000Z",
      sessionId: "s1",
      server: "dsh",
      resultBytes: 30,
      source: "hook:claude-code",
      toolUseId: "shared",
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:00:04.000Z",
      sessionId: "s2",
      server: "dsh",
      resultBytes: 40,
      source: "hook:claude-code",
      toolUseId: "shared",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 4);
  assert.equal(report.contextLoad?.resultBytes, 100);
});

test("run_code nested :ptc: results stay out of Context Load tokens", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "run_code",
      ts: "2026-12-30T10:01:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-code",
      resultBytes: 0,
      source: "hook:claude-code",
      toolUseId: "call_aa",
      argPreview: '{"code":"await tools.bash()"}',
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:01:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-code",
      resultBytes: 0,
      source: "hook:claude-code",
      toolUseId: "call_aa:ptc:1",
      argPreview: '{"command":"echo ghp_****9f2a"}',
      secretFindings: [{ ruleId: "github_token", direction: "arg", preview: "ghp_****9f2a" }],
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:01:02.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-code",
      resultBytes: 4000,
      source: "hook:claude-code",
      toolUseId: "call_aa:ptc:1",
      argPreview: '{"command":"echo ghp_****9f2a"}',
      secretFindings: [
        { ruleId: "github_token", direction: "arg", preview: "ghp_****9f2a" },
        { ruleId: "github_token", direction: "result", preview: "ghp_****9f2a" },
      ],
    }),
    call({
      tool: "read",
      ts: "2026-12-30T10:01:03.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 1600,
      source: "hook:claude-code",
      toolUseId: "call_aa:ptc:2",
      secretFindings: [{ ruleId: "aws_access_key_id", direction: "result", preview: "AKIA****MPLE" }],
    }),
    call({
      tool: "run_code",
      ts: "2026-12-30T10:01:04.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-code",
      resultBytes: 2400,
      source: "hook:claude-code",
      toolUseId: "call_aa",
      argPreview: '{"code":"await tools.bash()"}',
      secretFindings: [
        { ruleId: "github_token", direction: "result", preview: "ghp_****9f2a" },
        { ruleId: "aws_access_key_id", direction: "result", preview: "AKIA****MPLE" },
      ],
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T10:02:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 800,
      source: "hook:claude-code",
      toolUseId: "call_top",
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****abcd" }],
    }),
  ];

  const report = buildReport(records);
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.nested, 2);
  assert.equal(report.summary.warned, 1);
  assert.equal(report.contextLoad?.resultBytes, 2400 + 800);
  assert.equal(report.contextLoad?.estTokens, Math.ceil((2400 + 800) / 4));
  assert.equal(report.contextLoad?.nestedResultBytes, 4000 + 1600);
  assert.equal(report.contextLoad?.nestedCalls, 2);
  assert.equal(
    report.contextLoad?.heaviest.some((row) => row.tool === "read"),
    false,
  );
  assert.equal(report.secrets.length, 4);
  assert.deepEqual(
    report.secrets.map((row) => `${row.direction}:${row.ruleId}:${row.preview}`).sort(),
    [
      "arg:github_token:ghp_****9f2a",
      "result:aws_access_key_id:AKIA****MPLE",
      "result:github_token:ghp_****9f2a",
      "result:github_token:ghp_****abcd",
    ],
  );
  assert.equal(report.matched.filter((row) => row.matchedRule === "warn-code").length, 2);

  assert.equal(report.summary.nestedWarned, 1);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /nested    2   in-sandbox, not counted in calls \(1 warned\)/);
  assert.match(text, /results   3200 bytes   800 tok/);
  assert.match(text, /nested    5600 bytes   in-sandbox, excluded from tokens/);
  assert.equal(
    report.contextLoad?.tools.some((tool) => tool.tool === "read"),
    false,
  );
});

test("orphan nested findings stay visible when the parent call is missing", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-30T10:06:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-rm",
      resultBytes: 250,
      source: "hook:claude-code",
      toolUseId: "call_missing:ptc:1",
      argPreview: '{"command":"rm -rf /tmp/x"}',
      secretFindings: [{ ruleId: "jwt", direction: "result", preview: "eyJ****ssw5c" }],
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.nested, 0);
  assert.equal(report.summary.warned, 1);
  assert.equal(report.secrets.length, 1);
  assert.equal(report.matched.length, 1);
  assert.equal(report.secrets[0]?.preview, "eyJ****ssw5c");
  assert.equal(report.contextLoad?.resultBytes, 250);
  assert.equal(report.contextLoad?.estTokens, Math.ceil(250 / 4));
  assert.equal(report.contextLoad?.nestedResultBytes, 0);
  assert.equal(report.contextLoad?.nestedCalls, 0);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /eyJ\*\*\*\*ssw5c/);
  assert.match(text, /results   250 bytes   63 tok/);
});

test("unredacted arg findings stay visible when the same secret is redacted in the result", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-30T11:00:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 80,
      source: "hook:claude-code",
      toolUseId: "call_secret",
      secretFindings: [
        { ruleId: "github_token", direction: "arg", preview: "ghp_****9f2a" },
        { ruleId: "github_token", direction: "result", preview: "ghp_****9f2a", redacted: true },
      ],
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.secrets.length, 2);
  const arg = report.secrets.find((row) => row.direction === "arg");
  const result = report.secrets.find((row) => row.direction === "result");
  assert.equal(arg?.preview, "ghp_****9f2a");
  assert.equal(arg?.redacted, false);
  assert.equal(result?.preview, "ghp_****9f2a");
  assert.equal(result?.redacted, true);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /arg\s+github_token\s+ghp_\*\*\*\*9f2a/);
  assert.match(text, /result\s+github_token\s+ghp_\*\*\*\*9f2a\s+.*redacted/);
});

test("nested deny does not rewrite a completed parent, and nested denies stay on the nested line", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "run_code",
      ts: "2026-12-30T11:01:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "allow",
      resultBytes: 400,
      source: "hook:claude-code",
      toolUseId: "call_parent",
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T11:01:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "deny",
      matchedRule: "deny-force",
      resultBytes: 0,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_parent:ptc:1",
      argPreview: '{"command":"rm -rf /"}',
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.allowed, 1);
  assert.equal(report.summary.denied, 0);
  assert.equal(report.summary.nested, 1);
  assert.equal(report.summary.nestedDenied, 1);
  assert.equal(report.matched.length, 1);
  assert.equal(report.matched[0]?.decision, "deny");
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /nested    1   in-sandbox, not counted in calls \(1 denied\)/);
  assert.match(text, /denied    0/);
});

test("parent allow plus nested error keeps the parent ok and surfaces the nested error", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "run_code",
      ts: "2026-12-30T11:03:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "allow",
      resultBytes: 400,
      isError: false,
      source: "hook:claude-code",
      toolUseId: "call_ok",
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T11:03:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "allow",
      resultBytes: 80,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_ok:ptc:1",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.allowed, 1);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.nested, 1);
  assert.equal(report.summary.nestedErrors, 1);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /errors    0/);
  assert.match(text, /nested    1   in-sandbox, not counted in calls \(1 error\)/);
});

test("parent allow plus nested warn keeps the parent allow and surfaces the nested warn", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "run_code",
      ts: "2026-12-30T11:04:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "allow",
      resultBytes: 400,
      source: "hook:claude-code",
      toolUseId: "call_allow",
    }),
    call({
      tool: "bash",
      ts: "2026-12-30T11:04:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "warn",
      matchedRule: "warn-rm",
      resultBytes: 40,
      source: "hook:claude-code",
      toolUseId: "call_allow:ptc:1",
      argPreview: '{"command":"rm -rf /tmp/x"}',
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.allowed, 1);
  assert.equal(report.summary.warned, 0);
  assert.equal(report.summary.nested, 1);
  assert.equal(report.summary.nestedWarned, 1);
  assert.equal(report.matched.length, 1);
  assert.equal(report.matched[0]?.decision, "warn");
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /warned    0/);
  assert.match(text, /nested    1   in-sandbox, not counted in calls \(1 warned\)/);
  assert.match(text, /warn     dsh\/bash/);
});

test("orphan nested deny and error are counted as top-level calls", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-30T11:02:00.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "deny",
      matchedRule: "deny-force",
      resultBytes: 0,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_missing:ptc:1",
    }),
    call({
      tool: "read",
      ts: "2026-12-30T11:02:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      decision: "allow",
      resultBytes: 40,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_missing:ptc:2",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.nested, 0);
  assert.equal(report.summary.denied, 1);
  assert.equal(report.summary.errors, 1);
  assert.equal(report.matched.length, 1);
  assert.equal(report.contextLoad?.resultBytes, 40);
  assert.equal(report.contextLoad?.nestedCalls, 0);
  assert.equal(report.summary.nested, report.contextLoad?.nestedCalls);
});

test("legacy ledger records without toolUseId keep previous Context Load totals", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      ts: "2026-12-29T10:00:01.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 400,
      source: "hook:claude-code",
    }),
    call({
      tool: "read",
      ts: "2026-12-29T10:00:02.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 80,
      source: "hook:claude-code",
      secretFindings: [{ ruleId: "jwt", direction: "arg", preview: "eyJ****ssw5c" }],
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.nested, 0);
  assert.equal(report.contextLoad?.resultBytes, 480);
  assert.equal(report.contextLoad?.nestedResultBytes, 0);
  assert.equal(report.secrets.length, 1);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.equal(text.includes("in-sandbox"), false);
});

test("latest catalog per server wins and server filter applies", () => {
  const older: ToolsCatalogRecord = {
    v: 1,
    type: "tools_catalog",
    ts: "2026-12-28T09:00:00.000Z",
    sessionId: "s1",
    server: "fs",
    tools: [{ name: "old_tool", bytes: 10, chars: 10, estTokens: 3 }],
    duplicates: [],
    totalEstTokens: 3,
    totalBytes: 10,
  };
  const newer: ToolsCatalogRecord = {
    ...older,
    ts: "2026-12-28T11:00:00.000Z",
    tools: [{ name: "new_tool", bytes: 12, chars: 12, estTokens: 3 }],
  };
  const other: ToolsCatalogRecord = {
    ...older,
    server: "git",
    tools: [{ name: "git_status", bytes: 12, chars: 12, estTokens: 3 }],
  };
  const report = buildReport([older, newer, other], { server: "fs" });
  assert.equal(report.context.length, 1);
  assert.equal(report.context[0]?.unused[0]?.name, "new_tool");
});

test("quiet windows print a none Suggestions line instead of omitting the section", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2026-12-28T10:00:01.000Z", resultBytes: 40, source: "wrap" }),
    call({ tool: "read_file", ts: "2026-12-28T10:00:02.000Z", resultBytes: 80, source: "wrap" }),
  ];
  const report = buildReport(records);
  assert.deepEqual(report.suggestions, []);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /Suggestions/);
  assert.match(
    text,
    /none — no secrets, policy matches, nested errors, oversized results, or dominant context load in this window/,
  );
});

test("report suggestions name the tool and the number, ordered by impact, capped at 5", () => {
  const bulky = 40_000;
  const records: LedgerRecord[] = [
    call({
      tool: "web_search",
      ts: "2026-12-31T10:00:01.000Z",
      server: "search",
      resultBytes: bulky,
      source: "wrap",
    }),
    call({
      tool: "web_search",
      ts: "2026-12-31T10:00:02.000Z",
      server: "search",
      resultBytes: 8_000,
      source: "wrap",
    }),
    call({
      tool: "read_file",
      ts: "2026-12-31T10:00:03.000Z",
      server: "fs",
      resultBytes: 200,
      source: "wrap",
    }),
    call({
      tool: "secret_tool",
      ts: "2026-12-31T10:00:04.000Z",
      server: "mock",
      resultBytes: 40,
      source: "wrap",
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****9f2a" }],
    }),
    call({
      tool: "warn_tool",
      ts: "2026-12-31T10:00:05.000Z",
      server: "mock",
      decision: "warn",
      matchedRule: "warn-warn-tool",
      resultBytes: 20,
      source: "wrap",
    }),
    call({
      tool: "run_code",
      ts: "2026-12-31T10:00:07.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 100,
      source: "hook:claude-code",
      toolUseId: "call_parent",
    }),
    call({
      tool: "bash",
      ts: "2026-12-31T10:00:08.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 80,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_parent:ptc:1",
    }),
    call({
      tool: "bash",
      ts: "2026-12-31T10:00:09.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 40,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_parent:ptc:2",
    }),
    {
      v: 1,
      type: "policy_error",
      ts: "2026-12-31T10:00:00.000Z",
      sessionId: "hook",
      server: "claude-code",
      message: "policy.json: unknown field \"patterns\"",
      source: "hook:claude-code",
    },
  ];

  const report = buildReport(records);
  assert.ok(report.suggestions.length <= 5);
  assert.equal(report.suggestions[0]?.kind, "policy_invalid");
  assert.match(report.suggestions[0]?.text ?? "", /unknown field "patterns"/);
  assert.equal(report.suggestions[1]?.kind, "secret");
  assert.match(report.suggestions[1]?.text ?? "", /mock\/secret_tool/);
  assert.match(report.suggestions[1]?.text ?? "", /1 secret/);
  assert.match(report.suggestions[1]?.text ?? "", /Add --redact-secrets to the hook command/);
  assert.match(report.suggestions[1]?.text ?? "", /rotate the exposed key/);

  const nested = report.suggestions.find((row) => row.kind === "nested_error");
  assert.ok(nested);
  assert.match(nested?.text ?? "", /dsh\/bash inside dsh\/run_code/);
  assert.match(nested?.text ?? "", /2 nested errors/);

  const policyMatch = report.suggestions.find((row) => row.kind === "policy_match");
  assert.ok(policyMatch);
  assert.match(policyMatch?.text ?? "", /mock\/warn_tool matched rule warn-warn-tool 1 time \(warn\)/);
  assert.match(policyMatch?.text ?? "", /Tighten it to deny or narrow its pattern/);

  const oversized = report.suggestions.find((row) => row.kind === "oversized_result");
  assert.ok(oversized);
  assert.match(oversized?.text ?? "", /search\/web_search/);
  assert.match(oversized?.text ?? "", /40000 bytes/);
  assert.match(oversized?.text ?? "", /10000 tok/);

  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /Suggestions/);
  for (const suggestion of report.suggestions) {
    assert.equal(text.includes(suggestion.text), true);
  }
  assert.equal(text.includes("none — no secrets"), false);

  const again = buildReport(records);
  assert.deepEqual(
    again.suggestions.map((row) => row.text),
    report.suggestions.map((row) => row.text),
  );
});

test("a tool that dominates Context Load is suggested when no single result is oversized", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "web_search",
      ts: "2026-12-31T11:00:01.000Z",
      server: "search",
      resultBytes: 6_000,
      source: "wrap",
    }),
    call({
      tool: "web_search",
      ts: "2026-12-31T11:00:02.000Z",
      server: "search",
      resultBytes: 6_000,
      source: "wrap",
    }),
    call({
      tool: "read_file",
      ts: "2026-12-31T11:00:03.000Z",
      server: "fs",
      resultBytes: 400,
      source: "wrap",
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.contextLoad?.resultBytes, 12_400);
  assert.ok((report.contextLoad?.estTokens ?? 0) >= 1000);
  const dominant = report.suggestions.find((row) => row.kind === "context_load");
  assert.ok(dominant);
  assert.match(dominant?.text ?? "", /search\/web_search/);
  assert.match(dominant?.text ?? "", /12000 bytes/);
  assert.match(dominant?.text ?? "", /97% of Context Load/);
  assert.match(dominant?.text ?? "", /Limit its output, paginate, or disable it in that client/);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /search\/web_search accounts for 12000 bytes/);
});

test("suggestions keep the five highest-impact lines", () => {
  const records: LedgerRecord[] = [
    {
      v: 1,
      type: "policy_error",
      ts: "2026-12-31T13:00:00.000Z",
      sessionId: "hook",
      server: "claude-code",
      message: "policy.json: invalid",
    },
    call({
      tool: "secret_a",
      ts: "2026-12-31T13:00:01.000Z",
      server: "mock",
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****aaaa" }],
    }),
    call({
      tool: "secret_b",
      ts: "2026-12-31T13:00:02.000Z",
      server: "mock",
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****bbbb" }],
    }),
    call({
      tool: "run_code",
      ts: "2026-12-31T13:00:03.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 40,
      source: "hook:claude-code",
      toolUseId: "call_cap",
    }),
    call({
      tool: "bash",
      ts: "2026-12-31T13:00:04.000Z",
      sessionId: "dsh-a",
      server: "dsh",
      resultBytes: 20,
      isError: true,
      source: "hook:claude-code",
      toolUseId: "call_cap:ptc:1",
    }),
    call({
      tool: "warn_tool",
      ts: "2026-12-31T13:00:05.000Z",
      server: "mock",
      decision: "warn",
      matchedRule: "warn-warn-tool",
      resultBytes: 12,
    }),
    call({
      tool: "web_search",
      ts: "2026-12-31T13:00:06.000Z",
      server: "search",
      resultBytes: 40_000,
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.suggestions.length, 5);
  assert.deepEqual(
    report.suggestions.map((row) => row.kind),
    ["policy_invalid", "secret", "secret", "nested_error", "policy_match"],
  );
  assert.equal(
    report.suggestions.some((row) => row.kind === "oversized_result"),
    false,
  );
});

test("policy suggestions say when the matched rule id was not recorded", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "warn_tool",
      ts: "2026-12-31T14:00:01.000Z",
      server: "mock",
      decision: "warn",
      resultBytes: 12,
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.suggestions[0]?.kind, "policy_match");
  assert.match(report.suggestions[0]?.text ?? "", /rule id not recorded/);
  assert.match(report.suggestions[0]?.text ?? "", /1 time \(warn\)/);
});

test("redacted secrets still suggest rotating the key", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "secret_tool",
      ts: "2026-12-31T12:00:01.000Z",
      server: "mock",
      resultBytes: 40,
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****9f2a", redacted: true }],
    }),
  ];
  const report = buildReport(records);
  assert.equal(report.suggestions.length, 1);
  assert.equal(report.suggestions[0]?.kind, "secret");
  assert.match(report.suggestions[0]?.text ?? "", /all redacted in results/);
  assert.match(report.suggestions[0]?.text ?? "", /Rotate the exposed key/);
  assert.equal((report.suggestions[0]?.text ?? "").includes("--redact-secrets"), false);
});
