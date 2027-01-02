import { mkdir, readFile, appendFile } from "node:fs/promises";
import { dirname } from "node:path";

import { containsRawSecret } from "./secrets.js";
import type { LedgerRecord, LedgerWriter } from "./types.js";

export function assertLedgerLineSafe(line: string): void {
  if (containsRawSecret(line)) {
    throw new Error("refusing to write a ledger line that contains a raw secret");
  }
}

export class FileLedger implements LedgerWriter {
  private chain: Promise<void> = Promise.resolve();

  constructor(readonly path: string) {}

  append(record: LedgerRecord): Promise<void> {
    try {
      const line = JSON.stringify(record);
      assertLedgerLineSafe(line);
      const payload = `${line}\n`;
      const next = this.chain.then(() => appendFile(this.path, payload, "utf8"));
      this.chain = next.catch(() => undefined);
      return next;
    } catch (err) {
      return Promise.reject(err);
    }
  }

  async flush(): Promise<void> {
    await this.chain;
  }
}

export class MemoryLedger implements LedgerWriter {
  readonly records: LedgerRecord[] = [];

  async append(record: LedgerRecord): Promise<void> {
    assertLedgerLineSafe(JSON.stringify(record));
    this.records.push(record);
  }
}

export async function openLedger(path: string): Promise<FileLedger> {
  await mkdir(dirname(path), { recursive: true });
  return new FileLedger(path);
}

export interface LedgerReadResult {
  records: LedgerRecord[];
  skipped: number;
}

function isLedgerRecord(value: unknown): value is LedgerRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return false;
  if (typeof record.ts !== "string" || typeof record.sessionId !== "string") return false;
  if (typeof record.server !== "string") return false;
  if (record.type === "policy_error") {
    return typeof record.message === "string" && record.message.length > 0;
  }
  return (
    record.type === "session_start" ||
    record.type === "tools_catalog" ||
    record.type === "tool_call" ||
    record.type === "session_end"
  );
}

export async function readLedger(path: string): Promise<LedgerReadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") {
      const error = new Error(`ledger not found: ${path}`);
      (error as Error & { code?: string }).code = "ENOENT";
      throw error;
    }
    throw err;
  }

  const records: LedgerRecord[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isLedgerRecord(parsed)) {
        skipped += 1;
        continue;
      }
      records.push(parsed);
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}

export function filterRecords(
  records: LedgerRecord[],
  opts: { sinceMs?: number; untilMs?: number; server?: string },
): LedgerRecord[] {
  return records.filter((record) => {
    if (opts.server !== undefined && record.server !== opts.server) return false;
    if (opts.sinceMs !== undefined || opts.untilMs !== undefined) {
      const ts = Date.parse(record.ts);
      if (!Number.isFinite(ts)) return false;
      if (opts.sinceMs !== undefined && ts < opts.sinceMs) return false;
      if (opts.untilMs !== undefined && ts >= opts.untilMs) return false;
    }
    return true;
  });
}

export interface HarnessRecord {
  source?: string;
  server: string;
  sessionId?: string;
  host?: string;
}

/**
 * Infer a host per `sessionId`. An explicit `host` wins. Otherwise a session
 * that wrote any `server: "dsh"` record is dsh, including later MCP calls
 * whose `server` is the MCP name.
 */
export function inferSessionHosts(records: HarnessRecord[]): Map<string, string> {
  const hosts = new Map<string, string>();
  for (const record of records) {
    if (record.sessionId === undefined || record.sessionId.length === 0) continue;
    if (typeof record.host === "string" && record.host.length > 0) {
      hosts.set(record.sessionId, record.host);
    }
  }
  for (const record of records) {
    if (record.sessionId === undefined || record.sessionId.length === 0) continue;
    if (hosts.has(record.sessionId)) continue;
    if (record.server === "dsh") hosts.set(record.sessionId, "dsh");
  }
  return hosts;
}

/**
 * Harness key for last-write and Trends stopped-source checks.
 * Prefer `host`, then the session inference, then `server: "dsh"`, then `source`.
 */
export function ledgerWriteKey(record: HarnessRecord, sessionHosts?: Map<string, string>): string {
  if (typeof record.host === "string" && record.host.length > 0) return record.host;
  if (record.sessionId !== undefined && sessionHosts !== undefined) {
    const inferred = sessionHosts.get(record.sessionId);
    if (inferred !== undefined) return inferred;
  }
  if (record.server === "dsh") return "dsh";
  if (record.source === "hook:claude-code") return "claude-code";
  if (record.source === "hook:codex") return "codex";
  return record.source ?? "unknown";
}

/** Human label for a harness key. Never returns `hook:claude-code`. */
export function harnessDisplayName(key: string): string {
  if (key === "claude-code" || key === "hook:claude-code") return "Claude Code";
  if (key === "codex" || key === "hook:codex") return "Codex";
  if (key === "dsh") return "dsh";
  return key;
}
