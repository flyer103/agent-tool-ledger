import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { filterRecords } from "../src/ledger.js";
import { buildReport, formatReport } from "../src/report.js";
import {
  ALL_TIME_TREND_WINDOW,
  REGRESSION_MIN_BYTE_DELTA,
  buildTrends,
} from "../src/trends.js";
import type { LedgerRecord, ToolCallRecord } from "../src/types.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const NOW = Date.parse("2027-01-02T12:00:00.000Z");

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
    source: "wrap",
    ...partial,
  };
}

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

test("filterRecords untilMs keeps the previous window half-open", () => {
  const records: LedgerRecord[] = [
    call({ tool: "before", ts: "2027-01-01T11:59:59.000Z" }),
    call({ tool: "edge", ts: "2027-01-01T12:00:00.000Z" }),
  ];
  const previous = filterRecords(records, {
    sinceMs: Date.parse("2026-12-31T12:00:00.000Z"),
    untilMs: Date.parse("2027-01-01T12:00:00.000Z"),
  });
  assert.deepEqual(
    previous.map((record) => (record.type === "tool_call" ? record.tool : record.type)),
    ["before"],
  );
});

test("empty previous window prints one honest Trends line and no fake deltas", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2027-01-02T10:00:00.000Z", resultBytes: 40 }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(report.trends.comparison, "none");
  assert.equal(report.trends.reason !== null, true);
  assert.equal(report.trends.tools.length, 0);
  assert.equal(report.trends.regressions.length, 0);
  assert.match(report.trends.reason ?? "", /no data before /);
  assert.match(report.trends.reason ?? "", /previous 24h of history/);
  assert.equal("available" in report.trends, false);
  assert.equal("unavailableReason" in report.trends, false);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /Trends/);
  assert.match(
    text,
    /no data before .+ yet; comparison starts once the ledger has a previous 24h of history/,
  );
  assert.equal(text.includes(" vs "), false);
  assert.equal(text.includes("regression"), false);
});

test("result-byte regression needs both 2x and +100KiB", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "web_search",
      server: "search",
      ts: "2027-01-01T10:00:00.000Z",
      resultBytes: 80_000,
    }),
    call({
      tool: "web_search",
      server: "search",
      ts: "2027-01-02T10:00:00.000Z",
      resultBytes: 400_000,
    }),
    call({
      tool: "read_file",
      ts: "2027-01-01T10:01:00.000Z",
      resultBytes: 10_000,
    }),
    call({
      tool: "read_file",
      ts: "2027-01-02T10:01:00.000Z",
      resultBytes: 20_000,
    }),
    call({
      tool: "wide_jump",
      ts: "2027-01-01T10:02:00.000Z",
      resultBytes: 200_000,
    }),
    call({
      tool: "wide_jump",
      ts: "2027-01-02T10:02:00.000Z",
      resultBytes: 200_000 + REGRESSION_MIN_BYTE_DELTA + 10_000,
    }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(report.trends.comparison, "partial");
  assert.match(report.trends.reason ?? "", /baseline partial: history starts /);
  assert.equal(report.trends.regressions.length, 1);
  assert.equal(report.trends.regressions[0]?.tool, "web_search");
  assert.equal(report.trends.regressions[0]?.resultBytesNow, 400_000);
  assert.equal(report.trends.regressions[0]?.resultBytesBefore, 80_000);
  assert.equal(report.trends.regressions[0]?.resultBytesDelta, 320_000);
  assert.equal(report.trends.regressions[0]?.ratio, 5);
  const search = report.trends.tools.find((row) => row.tool === "web_search");
  assert.equal(search?.callsNow, 1);
  assert.equal(search?.callsBefore, 1);
  assert.equal(search?.resultBytesDelta, 320_000);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /last 24h vs previous 24h/);
  assert.match(text, /regression search\/web_search {2}390\.6 KB vs 78\.1 KB \(5\.0×, \+312\.5 KB\)/);
  assert.equal(text.includes("regression fs/read_file"), false);
  assert.equal(text.includes("regression fs/wide_jump"), false);
});

test("new tools are those seen now and absent from the previous window", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2027-01-01T10:00:00.000Z", resultBytes: 40 }),
    call({ tool: "read_file", ts: "2027-01-02T10:00:00.000Z", resultBytes: 50 }),
    call({
      tool: "fresh_tool",
      server: "mock",
      ts: "2027-01-02T10:01:00.000Z",
      resultBytes: 120,
    }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.deepEqual(
    report.trends.newTools.map((row) => `${row.server}/${row.tool}`),
    ["mock/fresh_tool"],
  );
  assert.equal(report.trends.newTools[0]?.calls, 1);
  assert.equal(report.trends.newTools[0]?.resultBytes, 120);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /new mock\/fresh_tool {2}1 call {2}120 B/);
  assert.equal(
    report.trends.regressions.some((row) => row.tool === "fresh_tool"),
    false,
  );
});

test("a new bulky tool is listed under new and not as a regression", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2027-01-01T10:00:00.000Z", resultBytes: 40 }),
    call({
      tool: "bash",
      server: "dsh",
      source: "hook:claude-code",
      host: "dsh",
      ts: "2027-01-02T10:00:00.000Z",
      resultBytes: 400_000,
    }),
    call({
      tool: "web_fetch",
      server: "dsh",
      source: "hook:claude-code",
      host: "dsh",
      ts: "2027-01-02T10:01:00.000Z",
      resultBytes: 300_000,
    }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.deepEqual(
    report.trends.newTools.map((row) => `${row.server}/${row.tool}`),
    ["dsh/bash", "dsh/web_fetch"],
  );
  assert.equal(report.trends.regressions.length, 0);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.equal(text.includes("regression dsh/bash"), false);
  assert.equal(text.includes("regression dsh/web_fetch"), false);
  assert.match(text, /new dsh\/bash/);
  assert.match(text, /new dsh\/web_fetch/);
});

test("stopped harness uses doctor attribution and warns when writes disappear", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "Bash",
      server: "codex",
      sessionId: "codex-sess",
      source: "hook:codex",
      ts: "2027-01-01T09:00:00.000Z",
      resultBytes: 20,
    }),
    call({
      tool: "bash",
      server: "dsh",
      sessionId: "dsh-sess",
      source: "hook:claude-code",
      ts: "2027-01-01T09:30:00.000Z",
      resultBytes: 30,
    }),
    call({
      tool: "Bash",
      server: "claude-code",
      sessionId: "cc-sess",
      source: "hook:claude-code",
      ts: "2027-01-01T10:00:00.000Z",
      resultBytes: 16,
    }),
    call({
      tool: "Bash",
      server: "claude-code",
      sessionId: "cc-sess",
      source: "hook:claude-code",
      ts: "2027-01-02T10:00:00.000Z",
      resultBytes: 18,
    }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.deepEqual(
    report.trends.stoppedSources.map((row) => row.source),
    ["codex", "dsh"],
  );
  assert.equal(report.trends.stoppedSources[0]?.currentRecords, 0);
  assert.equal(report.trends.stoppedSources[1]?.currentRecords, 0);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  const trendsText = text.slice(text.indexOf("Trends"), text.indexOf("Secret Leak Findings"));
  assert.match(trendsText, /⚠ dsh stopped writing: last write .+, 0 records in this window/);
  assert.match(trendsText, /⚠ Codex stopped writing: last write .+, 0 records in this window/);
  assert.equal(trendsText.includes("hook:claude-code"), false);
  assert.equal(trendsText.includes("hook:codex"), false);
});

test("dsh MCP calls in the same session are attributed to dsh, not Claude Code", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "bash",
      server: "dsh",
      sessionId: "dsh-sess",
      source: "hook:claude-code",
      ts: "2027-01-01T09:00:00.000Z",
      resultBytes: 30,
    }),
    call({
      tool: "read_file",
      server: "filesystem",
      sessionId: "dsh-sess",
      source: "hook:claude-code",
      ts: "2027-01-01T09:01:00.000Z",
      resultBytes: 80,
    }),
    call({
      tool: "bash",
      server: "dsh",
      sessionId: "dsh-sess",
      source: "hook:claude-code",
      host: "dsh",
      ts: "2027-01-02T10:00:00.000Z",
      resultBytes: 32,
    }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(
    report.trends.stoppedSources.some((row) => row.source === "claude-code"),
    false,
  );
  const text = formatReport(report, "/tmp/ledger.jsonl");
  const trendsText = text.slice(text.indexOf("Trends"), text.indexOf("Secret Leak Findings"));
  assert.equal(trendsText.includes("Claude Code stopped"), false);
  assert.equal(trendsText.includes("hook:claude-code"), false);
});

test("older history with an empty previous window is not reported as missing history", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2026-12-28T10:00:00.000Z", resultBytes: 40 }),
    call({ tool: "fresh_tool", server: "mock", ts: "2027-01-02T10:00:00.000Z", resultBytes: 120 }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(report.trends.comparison, "partial");
  assert.match(
    report.trends.reason ?? "",
    /no records in previous 24h \(.+ – .+\); earlier history exists from 2026-12-28T10:00:00.000Z/,
  );
  assert.equal(report.trends.newTools.length, 0);
  assert.equal(report.trends.stoppedSources.length, 0);
  assert.equal(report.trends.tools[0]?.tool, "fresh_tool");
  assert.equal(report.trends.tools[0]?.callsNow, 1);
  assert.equal(report.trends.tools[0]?.resultBytesNow, 120);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  const trendsText = text.slice(text.indexOf("Trends"), text.indexOf("Secret Leak Findings"));
  assert.match(
    trendsText,
    /no records in previous 24h \(.+ – .+\); earlier history exists from /,
  );
  assert.equal(trendsText.includes("no data before"), false);
  assert.equal(trendsText.includes("new mock/fresh_tool"), false);
  assert.equal(/\d+ vs \d+/.test(trendsText), false);
  assert.match(trendsText, /mock\/fresh_tool/);
  assert.match(trendsText, /120 B/);
});

test("partial previous window notes when history starts inside it", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2027-01-01T08:00:00.000Z", resultBytes: 40 }),
    call({ tool: "read_file", ts: "2027-01-02T10:00:00.000Z", resultBytes: 80 }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(report.trends.comparison, "partial");
  assert.equal(report.trends.historyStarts, "2027-01-01T08:00:00.000Z");
  assert.match(report.trends.reason ?? "", /baseline partial: history starts 2027-01-01T08:00:00.000Z/);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /baseline partial: history starts /);
});

test("capped Trends lists print +N more", () => {
  const records: LedgerRecord[] = [];
  for (let i = 0; i < 7; i += 1) {
    records.push(
      call({
        tool: `tool_${i}`,
        ts: "2027-01-01T10:00:00.000Z",
        resultBytes: 1000 + i,
      }),
    );
    records.push(
      call({
        tool: `tool_${i}`,
        ts: "2027-01-02T10:00:00.000Z",
        resultBytes: 2000 + i * 10,
      }),
    );
  }
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(report.trends.tools.length, 5);
  assert.equal(report.trends.toolsMore, 2);
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /\+2 more/);
});

test("deny warn and secret counts reconcile with the current report window", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "read_file",
      ts: "2027-01-01T10:00:00.000Z",
      decision: "warn",
      resultBytes: 10,
    }),
    call({
      tool: "delete_file",
      ts: "2027-01-02T10:00:00.000Z",
      decision: "deny",
      resultBytes: 0,
    }),
    call({
      tool: "read_file",
      ts: "2027-01-02T10:01:00.000Z",
      decision: "warn",
      resultBytes: 12,
      secretFindings: [{ ruleId: "github_token", direction: "result", preview: "ghp_****9f2a" }],
    }),
    call({
      tool: "run_code",
      server: "dsh",
      source: "hook:claude-code",
      ts: "2027-01-02T10:02:00.000Z",
      resultBytes: 400,
      toolUseId: "call_parent",
    }),
    call({
      tool: "bash",
      server: "dsh",
      source: "hook:claude-code",
      ts: "2027-01-02T10:02:01.000Z",
      resultBytes: 4_000,
      toolUseId: "call_parent:ptc:1",
    }),
  ];
  const report = buildReport(records, { since: "24h", now: NOW });
  assert.equal(report.trends.denied.now, report.summary.denied);
  assert.equal(report.trends.warned.now, report.summary.warned);
  assert.equal(report.trends.secrets.now, report.secrets.length);
  assert.equal(report.trends.denied.before, 0);
  assert.equal(report.trends.warned.before, 1);
  const topLevelBytes = report.trends.tools.reduce((sum, row) => sum + row.resultBytesNow, 0);
  assert.equal(topLevelBytes, report.contextLoad?.resultBytes);
  assert.equal(
    report.trends.tools.some((row) => row.tool === "bash"),
    false,
  );
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /denied 1 vs 0 \(\+1\) {3}warned 1 vs 1 \(0\) {3}secrets 1 vs 0 \(\+1\)/);
});

test("all-time report compares last 24h with the 24h before", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2027-01-01T10:00:00.000Z", resultBytes: 40 }),
    call({ tool: "read_file", ts: "2027-01-02T10:00:00.000Z", resultBytes: 80 }),
    call({ tool: "ancient", ts: "2026-12-01T10:00:00.000Z", resultBytes: 8 }),
  ];
  const report = buildReport(records, { now: NOW });
  assert.equal(report.window.sinceLabel, null);
  assert.equal(report.summary.total, 3);
  assert.equal(report.trends.window.allTimeFallback, true);
  assert.equal(report.trends.window.label, ALL_TIME_TREND_WINDOW);
  assert.equal(report.trends.comparison, "full");
  assert.equal(report.trends.reason, null);
  const read = report.trends.tools.find((row) => row.tool === "read_file");
  assert.equal(read?.callsNow, 1);
  assert.equal(read?.callsBefore, 1);
  assert.equal(read?.resultBytesNow, 80);
  assert.equal(read?.resultBytesBefore, 40);
  assert.equal(
    report.trends.tools.some((row) => row.tool === "ancient"),
    false,
  );
  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /window:   all time/);
  assert.match(text, /last 24h vs previous 24h \(report window is all time\)/);
});

test("injected window boundaries drive the pure trends function", () => {
  const records: LedgerRecord[] = [
    call({ tool: "read_file", ts: "2027-01-02T08:00:00.000Z", resultBytes: 10 }),
    call({ tool: "read_file", ts: "2027-01-02T11:00:00.000Z", resultBytes: 30 }),
  ];
  const trends = buildTrends(records, {
    since: "2h",
    now: NOW,
    currentStartMs: Date.parse("2027-01-02T10:00:00.000Z"),
    previousStartMs: Date.parse("2027-01-02T08:00:00.000Z"),
  });
  assert.equal(trends.comparison, "full");
  assert.equal(trends.tools[0]?.resultBytesNow, 30);
  assert.equal(trends.tools[0]?.resultBytesBefore, 10);
});

test("report --json includes the trends object", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-trends-json-"));
  const ledger = join(dir, "ledger.jsonl");
  const now = Date.now();
  const records: LedgerRecord[] = [
    call({
      tool: "read_file",
      ts: new Date(now - 50 * 3_600_000).toISOString(),
      resultBytes: 40,
    }),
    call({
      tool: "web_search",
      server: "search",
      ts: new Date(now - 30 * 3_600_000).toISOString(),
      resultBytes: 80_000,
    }),
    call({
      tool: "web_search",
      server: "search",
      ts: new Date(now - 2 * 3_600_000).toISOString(),
      resultBytes: 400_000,
    }),
    call({
      tool: "fresh_tool",
      server: "mock",
      ts: new Date(now - 1 * 3_600_000).toISOString(),
      resultBytes: 24,
    }),
  ];
  await writeFile(ledger, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  const jsonReport = await run(["report", "--ledger", ledger, "--since", "24h", "--json"]);
  assert.equal(jsonReport.code, 0, jsonReport.stderr);
  const parsed = JSON.parse(jsonReport.stdout) as {
    trends: {
      comparison: "none" | "partial" | "full";
      reason: string | null;
      window: { label: string; allTimeFallback: boolean };
      tools: Array<{ tool: string; resultBytesNow: number; resultBytesBefore: number }>;
      regressions: Array<{ tool: string; resultBytesDelta: number }>;
      newTools: Array<{ tool: string }>;
      stoppedSources: unknown[];
      denied: { now: number; before: number; delta: number };
      warned: { now: number; before: number; delta: number };
      secrets: { now: number; before: number; delta: number };
    };
  };
  assert.equal(parsed.trends.comparison, "full");
  assert.equal(parsed.trends.reason, null);
  assert.equal("available" in parsed.trends, false);
  assert.equal("unavailableReason" in parsed.trends, false);
  assert.equal(parsed.trends.window.label, "24h");
  assert.equal(parsed.trends.window.allTimeFallback, false);
  assert.equal(parsed.trends.regressions[0]?.tool, "web_search");
  assert.equal(parsed.trends.regressions[0]?.resultBytesDelta, 320_000);
  assert.equal(parsed.trends.newTools[0]?.tool, "fresh_tool");
  assert.equal(typeof parsed.trends.denied.delta, "number");
  assert.equal(typeof parsed.trends.warned.now, "number");
  assert.equal(typeof parsed.trends.secrets.before, "number");
  assert.ok(Array.isArray(parsed.trends.stoppedSources));
  assert.ok(parsed.trends.tools.some((row) => row.tool === "web_search" && row.resultBytesNow === 400_000));
});
