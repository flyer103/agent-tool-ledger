import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReport, formatReport, percentile } from "../src/report.js";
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
