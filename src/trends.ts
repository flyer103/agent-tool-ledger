import { parseSince } from "./duration.js";
import { filterRecords, inferSessionHosts, ledgerWriteKey } from "./ledger.js";
import type { LedgerRecord, ToolCallRecord } from "./types.js";
import {
  collapseCallsByToolUseId,
  countSecretRows,
  isToolCall,
  splitCountedCalls,
} from "./window-calls.js";

/** Result bytes at least this many times the previous window count as a regression, with the byte floor below. */
export const REGRESSION_BYTE_RATIO = 2;
/** Result bytes must also grow by at least this many bytes (100 KiB) to count as a regression. */
export const REGRESSION_MIN_BYTE_DELTA = 100 * 1024;
/** Human and JSON tool-delta rows kept, ranked by absolute result-byte change. */
export const MAX_TREND_TOOLS = 5;
export const MAX_TREND_REGRESSIONS = 5;
export const MAX_NEW_TOOLS = 5;
export const MAX_STOPPED_SOURCES = 5;
/** All-time reports still compare this window so a rerun has a previous period. */
export const ALL_TIME_TREND_WINDOW = "24h";

export interface TrendCountDelta {
  now: number;
  before: number;
  delta: number;
}

export interface TrendToolRow {
  server: string;
  tool: string;
  callsNow: number;
  callsBefore: number;
  callsDelta: number;
  resultBytesNow: number;
  resultBytesBefore: number;
  resultBytesDelta: number;
}

export interface TrendRegression {
  server: string;
  tool: string;
  resultBytesNow: number;
  resultBytesBefore: number;
  resultBytesDelta: number;
  ratio: number | null;
}

export interface TrendNewTool {
  server: string;
  tool: string;
  calls: number;
  resultBytes: number;
}

export interface TrendStoppedSource {
  source: string;
  lastWrite: string;
  previousRecords: number;
  currentRecords: number;
}

export interface TrendWindow {
  /** Duration label of each compared window, such as `24h`. */
  label: string;
  /** True when `report` had no `--since` and Trends used `24h` vs the prior `24h`. */
  allTimeFallback: boolean;
  now: string;
  currentStart: string;
  previousStart: string;
  previousEnd: string;
}

/**
 * Comparison of the report window with the equal-length window immediately
 * before it. Call counts and result bytes use the same top-level vs nested
 * split as Context Load.
 *
 * `available` is false only when the ledger has no records before the current
 * window. When the previous window is empty but older records exist,
 * `previousEmpty` is true and new/stopped lists are still filled.
 */
export interface Trends {
  window: TrendWindow;
  available: boolean;
  unavailableReason: string | null;
  previousEmpty: boolean;
  baselinePartial: boolean;
  historyStarts: string | null;
  tools: TrendToolRow[];
  toolsMore: number;
  regressions: TrendRegression[];
  regressionsMore: number;
  newTools: TrendNewTool[];
  newToolsMore: number;
  stoppedSources: TrendStoppedSource[];
  stoppedSourcesMore: number;
  denied: TrendCountDelta;
  warned: TrendCountDelta;
  secrets: TrendCountDelta;
}

export interface TrendsFilter {
  since?: string;
  server?: string;
  now?: number;
  /** Inclusive start of the current window. Injected by tests; otherwise derived from `since`/`now`. */
  currentStartMs?: number;
  /** Inclusive start of the previous window. Injected by tests. */
  previousStartMs?: number;
}

interface ToolTotals {
  server: string;
  tool: string;
  calls: number;
  resultBytes: number;
}

interface WindowStats {
  records: LedgerRecord[];
  tools: Map<string, ToolTotals>;
  denied: number;
  warned: number;
  secrets: number;
}

const ZERO_DELTA: TrendCountDelta = { now: 0, before: 0, delta: 0 };

function toolKey(server: string, tool: string): string {
  return `${server}\0${tool}`;
}

function signed(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

function trimDecimal(value: number): string {
  const text = value.toFixed(1);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** Compact byte size for human Trends lines. JSON keeps raw bytes. */
export function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  const abs = Math.abs(bytes);
  if (abs < 1024) return `${sign}${abs} B`;
  if (abs < 1024 * 1024) return `${sign}${trimDecimal(abs / 1024)} KB`;
  return `${sign}${trimDecimal(abs / (1024 * 1024))} MB`;
}

export function formatSignedBytes(delta: number): string {
  if (delta > 0) return `+${formatBytes(delta)}`;
  return formatBytes(delta);
}

function collectToolTotals(countedCalls: ToolCallRecord[]): Map<string, ToolTotals> {
  const tools = new Map<string, ToolTotals>();
  for (const call of countedCalls) {
    const key = toolKey(call.server, call.tool);
    const bucket = tools.get(key) ?? {
      server: call.server,
      tool: call.tool,
      calls: 0,
      resultBytes: 0,
    };
    bucket.calls += 1;
    bucket.resultBytes += call.resultBytes;
    tools.set(key, bucket);
  }
  return tools;
}

function windowStats(records: LedgerRecord[]): WindowStats {
  const calls = collapseCallsByToolUseId(records.filter(isToolCall));
  const { countedCalls } = splitCountedCalls(calls);
  return {
    records,
    tools: collectToolTotals(countedCalls),
    denied: countedCalls.filter((call) => call.decision === "deny").length,
    warned: countedCalls.filter((call) => call.decision === "warn").length,
    secrets: countSecretRows(calls),
  };
}

function countDelta(now: number, before: number): TrendCountDelta {
  return { now, before, delta: now - before };
}

function resolveWindow(filter: TrendsFilter): {
  now: number;
  currentStartMs: number;
  previousStartMs: number;
  label: string;
  allTimeFallback: boolean;
} {
  const now = filter.now ?? Date.now();
  if (filter.currentStartMs !== undefined && filter.previousStartMs !== undefined) {
    const durationMs = now - filter.currentStartMs;
    const label = filter.since ?? (durationMs === 24 * 3_600_000 ? ALL_TIME_TREND_WINDOW : `${durationMs}ms`);
    return {
      now,
      currentStartMs: filter.currentStartMs,
      previousStartMs: filter.previousStartMs,
      label,
      allTimeFallback: filter.since === undefined,
    };
  }
  const allTimeFallback = filter.since === undefined;
  const label = filter.since ?? ALL_TIME_TREND_WINDOW;
  const currentStartMs = parseSince(label, now);
  const durationMs = now - currentStartMs;
  return {
    now,
    currentStartMs,
    previousStartMs: currentStartMs - durationMs,
    label,
    allTimeFallback,
  };
}

function earliestTs(records: LedgerRecord[]): string | null {
  let earliest: string | null = null;
  for (const record of records) {
    if (!Number.isFinite(Date.parse(record.ts))) continue;
    if (earliest === null || record.ts < earliest) earliest = record.ts;
  }
  return earliest;
}

function lastWriteBySource(records: LedgerRecord[], sessionHosts: Map<string, string>): Map<string, string> {
  const last = new Map<string, string>();
  for (const record of records) {
    const source = ledgerWriteKey(record, sessionHosts);
    const previous = last.get(source);
    if (previous === undefined || record.ts > previous) last.set(source, record.ts);
  }
  return last;
}

function countBySource(records: LedgerRecord[], sessionHosts: Map<string, string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const record of records) {
    const source = ledgerWriteKey(record, sessionHosts);
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return counts;
}

function isRegression(nowBytes: number, beforeBytes: number, existedBefore: boolean): boolean {
  if (!existedBefore) return false;
  const delta = nowBytes - beforeBytes;
  return nowBytes >= REGRESSION_BYTE_RATIO * beforeBytes && delta >= REGRESSION_MIN_BYTE_DELTA;
}

function ratioOf(nowBytes: number, beforeBytes: number): number | null {
  if (beforeBytes <= 0) return null;
  return nowBytes / beforeBytes;
}

function takeCapped<T>(rows: T[], max: number): { rows: T[]; more: number } {
  return { rows: rows.slice(0, max), more: Math.max(0, rows.length - max) };
}

function collectNewTools(toolRows: TrendToolRow[]): TrendNewTool[] {
  return toolRows
    .filter((row) => row.callsNow > 0 && row.callsBefore === 0)
    .map((row) => ({
      server: row.server,
      tool: row.tool,
      calls: row.callsNow,
      resultBytes: row.resultBytesNow,
    }))
    .sort(
      (a, b) => b.resultBytes - a.resultBytes || b.calls - a.calls || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool),
    );
}

function collectStoppedSources(
  previousRecords: LedgerRecord[],
  currentRecords: LedgerRecord[],
  scoped: LedgerRecord[],
  currentStartMs: number,
  previousStart: string,
): TrendStoppedSource[] {
  const sessionHosts = inferSessionHosts(scoped);
  const previousCounts = countBySource(previousRecords, sessionHosts);
  const currentCounts = countBySource(currentRecords, sessionHosts);
  const lastWrites = lastWriteBySource(scoped, sessionHosts);
  return [...previousCounts.entries()]
    .filter(([source, previousCount]) => {
      if (previousCount <= 0) return false;
      const currentCount = currentCounts.get(source) ?? 0;
      if (currentCount === 0) return true;
      const lastWrite = lastWrites.get(source);
      if (lastWrite === undefined) return true;
      const lastMs = Date.parse(lastWrite);
      return Number.isFinite(lastMs) && lastMs < currentStartMs;
    })
    .map(([source, previousCount]) => ({
      source,
      lastWrite: lastWrites.get(source) ?? previousStart,
      previousRecords: previousCount,
      currentRecords: currentCounts.get(source) ?? 0,
    }))
    .sort((a, b) => a.source.localeCompare(b.source));
}

function emptyTrends(
  window: TrendWindow,
  reason: string,
  extras: Partial<Trends> = {},
): Trends {
  return {
    window,
    available: false,
    unavailableReason: reason,
    previousEmpty: extras.previousEmpty ?? true,
    baselinePartial: extras.baselinePartial ?? false,
    historyStarts: extras.historyStarts ?? null,
    tools: [],
    toolsMore: 0,
    regressions: [],
    regressionsMore: 0,
    newTools: extras.newTools ?? [],
    newToolsMore: extras.newToolsMore ?? 0,
    stoppedSources: extras.stoppedSources ?? [],
    stoppedSourcesMore: extras.stoppedSourcesMore ?? 0,
    denied: extras.denied ?? ZERO_DELTA,
    warned: extras.warned ?? ZERO_DELTA,
    secrets: extras.secrets ?? ZERO_DELTA,
  };
}

/**
 * Pure comparison of two ledger windows. Window boundaries may be injected
 * so tests do not depend on wall-clock `Date.now()`.
 */
export function buildTrends(records: LedgerRecord[], filter: TrendsFilter = {}): Trends {
  const resolved = resolveWindow(filter);
  const window: TrendWindow = {
    label: resolved.label,
    allTimeFallback: resolved.allTimeFallback,
    now: new Date(resolved.now).toISOString(),
    currentStart: new Date(resolved.currentStartMs).toISOString(),
    previousStart: new Date(resolved.previousStartMs).toISOString(),
    previousEnd: new Date(resolved.currentStartMs).toISOString(),
  };

  const scoped = filterRecords(records, {
    ...(filter.server !== undefined ? { server: filter.server } : {}),
  });
  const currentRecords = filterRecords(scoped, { sinceMs: resolved.currentStartMs });
  const previousRecords = filterRecords(scoped, {
    sinceMs: resolved.previousStartMs,
    untilMs: resolved.currentStartMs,
  });
  const olderRecords = filterRecords(scoped, { untilMs: resolved.previousStartMs });
  const historyStarts = earliestTs(scoped);
  const historyStartsMs = historyStarts !== null ? Date.parse(historyStarts) : Number.NaN;
  const baselinePartial =
    Number.isFinite(historyStartsMs) &&
    historyStartsMs > resolved.previousStartMs &&
    historyStartsMs < resolved.currentStartMs;

  if (previousRecords.length === 0 && olderRecords.length === 0) {
    return emptyTrends(
      window,
      `no data before ${window.currentStart} yet; comparison starts once the ledger has a previous ${window.label} of history`,
      { historyStarts, previousEmpty: true },
    );
  }

  const current = windowStats(currentRecords);
  const previous = windowStats(previousRecords);
  const keys = new Set([...current.tools.keys(), ...previous.tools.keys()]);
  const toolRows: TrendToolRow[] = [...keys].map((key) => {
    const nowTool = current.tools.get(key);
    const beforeTool = previous.tools.get(key);
    const server = nowTool?.server ?? beforeTool?.server ?? "";
    const tool = nowTool?.tool ?? beforeTool?.tool ?? "";
    const callsNow = nowTool?.calls ?? 0;
    const callsBefore = beforeTool?.calls ?? 0;
    const resultBytesNow = nowTool?.resultBytes ?? 0;
    const resultBytesBefore = beforeTool?.resultBytes ?? 0;
    return {
      server,
      tool,
      callsNow,
      callsBefore,
      callsDelta: callsNow - callsBefore,
      resultBytesNow,
      resultBytesBefore,
      resultBytesDelta: resultBytesNow - resultBytesBefore,
    };
  });

  const newToolsAll = collectNewTools(toolRows);
  const newToolsCapped = takeCapped(newToolsAll, MAX_NEW_TOOLS);
  const stoppedAll = collectStoppedSources(
    previousRecords,
    currentRecords,
    scoped,
    resolved.currentStartMs,
    window.previousStart,
  );
  const stoppedCapped = takeCapped(stoppedAll, MAX_STOPPED_SOURCES);

  if (previousRecords.length === 0) {
    return {
      window,
      available: true,
      unavailableReason: `no records in previous ${window.label}`,
      previousEmpty: true,
      baselinePartial: false,
      historyStarts,
      tools: [],
      toolsMore: 0,
      regressions: [],
      regressionsMore: 0,
      newTools: newToolsCapped.rows,
      newToolsMore: newToolsCapped.more,
      stoppedSources: stoppedCapped.rows,
      stoppedSourcesMore: stoppedCapped.more,
      denied: countDelta(current.denied, 0),
      warned: countDelta(current.warned, 0),
      secrets: countDelta(current.secrets, 0),
    };
  }

  const regressionsAll: TrendRegression[] = toolRows
    .filter((row) => isRegression(row.resultBytesNow, row.resultBytesBefore, row.callsBefore > 0))
    .map((row) => ({
      server: row.server,
      tool: row.tool,
      resultBytesNow: row.resultBytesNow,
      resultBytesBefore: row.resultBytesBefore,
      resultBytesDelta: row.resultBytesDelta,
      ratio: ratioOf(row.resultBytesNow, row.resultBytesBefore),
    }))
    .sort(
      (a, b) =>
        b.resultBytesDelta - a.resultBytesDelta || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool),
    );
  const regressionsCapped = takeCapped(regressionsAll, MAX_TREND_REGRESSIONS);

  const toolsAll = [...toolRows].sort(
    (a, b) =>
      Math.abs(b.resultBytesDelta) - Math.abs(a.resultBytesDelta) ||
      Math.abs(b.callsDelta) - Math.abs(a.callsDelta) ||
      a.server.localeCompare(b.server) ||
      a.tool.localeCompare(b.tool),
  );
  const toolsCapped = takeCapped(toolsAll, MAX_TREND_TOOLS);

  return {
    window,
    available: true,
    unavailableReason: null,
    previousEmpty: false,
    baselinePartial,
    historyStarts,
    tools: toolsCapped.rows,
    toolsMore: toolsCapped.more,
    regressions: regressionsCapped.rows,
    regressionsMore: regressionsCapped.more,
    newTools: newToolsCapped.rows,
    newToolsMore: newToolsCapped.more,
    stoppedSources: stoppedCapped.rows,
    stoppedSourcesMore: stoppedCapped.more,
    denied: countDelta(current.denied, previous.denied),
    warned: countDelta(current.warned, previous.warned),
    secrets: countDelta(current.secrets, previous.secrets),
  };
}

export { signed as formatSignedDelta };
