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

/** dsh hook records keep source `hook:claude-code`; `--host dsh` sets `server` to `dsh`. */
export function ledgerWriteKey(record: { source?: string; server: string }): string {
  if (record.server === "dsh") return "dsh";
  return record.source ?? "unknown";
}
