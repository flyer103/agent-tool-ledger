import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseSince } from "../src/duration.js";
import { FileLedger, filterRecords, openLedger, readLedger } from "../src/ledger.js";
import type { LedgerRecord, ToolCallRecord } from "../src/types.js";

function call(ts: string, server: string, tool: string): ToolCallRecord {
  return {
    v: 1,
    type: "tool_call",
    ts,
    sessionId: "s1",
    server,
    tool,
    decision: "allow",
    durationMs: 4,
    argBytes: 2,
    resultBytes: 2,
    isError: false,
    secretFindings: [],
  };
}

test("parseSince accepts common windows and rejects junk", () => {
  const now = Date.parse("2026-12-28T12:00:00.000Z");
  assert.equal(parseSince("24h", now), now - 24 * 3_600_000);
  assert.equal(parseSince("7d", now), now - 7 * 86_400_000);
  assert.equal(parseSince("30m", now), now - 30 * 60_000);
  assert.equal(parseSince("1w", now), now - 604_800_000);
  assert.equal(parseSince("90s", now), now - 90_000);
  assert.throws(() => parseSince("24"), /Invalid duration/);
  assert.throws(() => parseSince("yesterday"), /Invalid duration/);
});

test("ledger append creates parent directories and round-trips JSONL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-ledger-"));
  const path = join(dir, "nested", "ledger.jsonl");
  const ledger = await openLedger(path);
  const start: LedgerRecord = {
    v: 1,
    type: "session_start",
    ts: "2026-12-28T10:00:00.000Z",
    sessionId: "s1",
    server: "fs",
    command: "node",
    redactSecrets: false,
  };
  await ledger.append(start);
  await ledger.append(call("2026-12-28T10:00:01.000Z", "fs", "read_file"));
  await ledger.flush();

  const text = await readFile(path, "utf8");
  assert.equal(text.trim().split("\n").length, 2);
  const read = await readLedger(path);
  assert.equal(read.skipped, 0);
  assert.equal(read.records.length, 2);
  assert.equal(read.records[0]?.type, "session_start");
  assert.equal(read.records[1]?.type, "tool_call");
});

test("readLedger skips malformed lines and missing ledgers throw", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-ledger-bad-"));
  const path = join(dir, "ledger.jsonl");
  await writeFile(
    path,
    [
      JSON.stringify(call("2026-12-28T10:00:00.000Z", "fs", "ok")),
      "{not json",
      JSON.stringify({ v: 1, type: "nope" }),
      "",
    ].join("\n"),
    "utf8",
  );
  const read = await readLedger(path);
  assert.equal(read.records.length, 1);
  assert.equal(read.skipped, 2);
  await assert.rejects(() => readLedger(join(dir, "missing.jsonl")), /ledger not found/);
});

test("time-window and server filters are inclusive on the boundary", () => {
  const records: LedgerRecord[] = [
    call("2026-12-28T09:59:59.000Z", "fs", "old"),
    call("2026-12-28T10:00:00.000Z", "fs", "edge"),
    call("2026-12-28T11:00:00.000Z", "git", "other"),
  ];
  const sinceMs = Date.parse("2026-12-28T10:00:00.000Z");
  const windowed = filterRecords(records, { sinceMs });
  assert.deepEqual(
    windowed.map((record) => (record.type === "tool_call" ? record.tool : record.type)),
    ["edge", "other"],
  );
  const server = filterRecords(windowed, { server: "fs" });
  assert.equal(server.length, 1);
  assert.equal(server[0]?.type === "tool_call" ? server[0].tool : "", "edge");
  const until = filterRecords(records, { untilMs: Date.parse("2026-12-28T10:00:00.000Z") });
  assert.deepEqual(
    until.map((record) => (record.type === "tool_call" ? record.tool : record.type)),
    ["old"],
  );
});

test("ledger refuses to persist a raw secret", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-ledger-secret-"));
  const path = join(dir, "ledger.jsonl");
  const ledger = new FileLedger(path);
  const secret = `ghp_${"a".repeat(32)}9f2a`;
  await assert.rejects(
    () =>
      ledger.append({
        ...call("2026-12-28T10:00:00.000Z", "fs", secret),
      }),
    /raw secret/,
  );
});
