import { BLOAT_TOKEN_THRESHOLD } from "./catalog.js";
import { parseSince } from "./duration.js";
import { filterRecords } from "./ledger.js";
import type {
  Decision,
  DuplicateGroup,
  LedgerRecord,
  PolicyErrorRecord,
  SecretFinding,
  ToolCallRecord,
  ToolsCatalogRecord,
} from "./types.js";
import { VERSION } from "./version.js";

export interface ReportFilter {
  since?: string;
  server?: string;
  now?: number;
}

export interface ToolStat {
  server: string;
  tool: string;
  count: number;
  errors: number;
  denied: number;
  p50Ms: number | null;
  avgEstTokens: number;
}

export interface SecretRow {
  ts: string;
  sessionId: string;
  server: string;
  tool: string;
  direction: SecretFinding["direction"];
  ruleId: string;
  preview: string;
  redacted: boolean;
  argPreview?: string;
}

export interface MatchedCallRow {
  ts: string;
  sessionId: string;
  server: string;
  tool: string;
  decision: Decision;
  matchedRule?: string;
  argPreview?: string;
}

export interface ContextLoadTool {
  server: string;
  tool: string;
  calls: number;
  totalEstTokens: number;
  avgEstTokens: number;
  maxEstTokens: number;
}

export interface ContextLoadSession {
  sessionId: string;
  estTokens: number;
}

export interface ContextLoadCall {
  ts: string;
  sessionId: string;
  server: string;
  tool: string;
  estTokens: number;
}

export interface ContextLoad {
  resultBytes: number;
  estTokens: number;
  /** Result bytes from nested `:ptc:` calls. Excluded from `estTokens`. */
  nestedResultBytes: number;
  nestedCalls: number;
  tools: ContextLoadTool[];
  sessions: ContextLoadSession[];
  heaviest: ContextLoadCall[];
}

export interface ContextServer {
  server: string;
  toolCount: number;
  schemaTokensPerTurn: number;
  schemaBytes: number;
  bloated: Array<{ name: string; estTokens: number; bytes: number }>;
  unused: Array<{ name: string; estTokens: number }>;
  reclaimableTokens: number;
  duplicates: DuplicateGroup[];
}

/**
 * Why a suggestion fired. Each kind is derived from numbers `buildReport`
 * already computes: policy errors, secret rows, nested errors, matched
 * warn/deny rows, and Context Load bytes/tokens.
 */
export type SuggestionKind =
  | "policy_invalid"
  | "secret"
  | "nested_error"
  | "policy_match"
  | "oversized_result"
  | "context_load";

/**
 * One actionable next step. `text` is the single human line: it names the
 * concrete tool when there is one, the number behind the finding, and what
 * to do. `impact` orders the list (higher first). The report keeps at most
 * `MAX_SUGGESTIONS`.
 */
export interface Suggestion {
  kind: SuggestionKind;
  impact: number;
  server: string | null;
  tool: string | null;
  text: string;
}

/** A single tool result at or above this size is worth capping or paging. 32 KiB ≈ 8k tokens. */
export const OVERSIZED_RESULT_BYTES = 32 * 1024;
/** A tool is dominant when it holds at least this share of Context Load tokens. */
export const DOMINANT_CONTEXT_SHARE = 0.4;
/** Skip dominance advice until Context Load is large enough to act on. */
export const DOMINANT_MIN_TOKENS = 1000;
export const MAX_SUGGESTIONS = 5;

export interface Report {
  version: string;
  generatedAt: string;
  window: {
    since: string | null;
    sinceLabel: string | null;
    server: string | null;
  };
  summary: {
    sessions: number;
    total: number;
    nested: number;
    nestedDenied: number;
    nestedWarned: number;
    nestedErrors: number;
    allowed: number;
    denied: number;
    warned: number;
    errors: number;
    latencyMs: { p50: number | null; p95: number | null };
    hookMode: boolean;
    topTools: ToolStat[];
    sources: Array<{ source: string; count: number }>;
  };
  secrets: SecretRow[];
  matched: MatchedCallRow[];
  contextLoad: ContextLoad | null;
  context: ContextServer[];
  policyErrors: string[];
  suggestions: Suggestion[];
}

/** Nearest-rank percentile. `p` is 0-100. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  const clamped = Math.max(0, Math.min(sorted.length - 1, index));
  return sorted[clamped] ?? null;
}

function isToolCall(record: LedgerRecord): record is ToolCallRecord {
  return record.type === "tool_call";
}

const NESTED_MARK = ":ptc:";

function decisionRank(decision: Decision): number {
  if (decision === "deny") return 3;
  if (decision === "ask") return 2;
  if (decision === "warn") return 1;
  return 0;
}

function moreRestrictive(left: Decision, right: Decision): Decision {
  return decisionRank(right) > decisionRank(left) ? right : left;
}

function isNestedCall(call: ToolCallRecord): boolean {
  return call.toolUseId !== undefined && call.toolUseId.includes(NESTED_MARK);
}

/** Root id is the `toolUseId` prefix before `:ptc:`. Records without an id stay unique. */
function rootCallId(call: ToolCallRecord, fallback: string): string {
  if (call.toolUseId === undefined || call.toolUseId.length === 0) return fallback;
  const mark = call.toolUseId.indexOf(NESTED_MARK);
  return mark === -1 ? call.toolUseId : call.toolUseId.slice(0, mark);
}

function findingKey(finding: SecretFinding): string {
  const redacted = finding.redacted === true ? "1" : "0";
  return `${finding.direction}\0${finding.ruleId}\0${finding.preview}\0${redacted}`;
}

function mergeFindings(left: SecretFinding[], right: SecretFinding[]): SecretFinding[] {
  const merged = new Map<string, SecretFinding>();
  for (const finding of [...left, ...right]) {
    const key = findingKey(finding);
    if (!merged.has(key)) merged.set(key, { ...finding });
  }
  return [...merged.values()];
}

/**
 * PreToolUse and PostToolUse share a `toolUseId`. Keep the later completion
 * (duration, result bytes, result findings) and preserve warn/deny/secret
 * data that only the earlier record carried. Records without a toolUseId
 * stay separate. Keys are scoped by session.
 */
function mergeCallRecords(earlier: ToolCallRecord, later: ToolCallRecord): ToolCallRecord {
  const merged: ToolCallRecord = {
    ...later,
    decision: moreRestrictive(earlier.decision, later.decision),
    secretFindings: mergeFindings(earlier.secretFindings, later.secretFindings),
    isError: later.isError || earlier.decision === "deny" || earlier.isError,
  };
  if (later.matchedRule === undefined && earlier.matchedRule !== undefined) {
    merged.matchedRule = earlier.matchedRule;
  }
  if (later.argPreview === undefined && earlier.argPreview !== undefined) {
    merged.argPreview = earlier.argPreview;
  }
  return merged;
}

function collapseCallsByToolUseId(calls: ToolCallRecord[]): ToolCallRecord[] {
  const indexByKey = new Map<string, number>();
  const collapsed: ToolCallRecord[] = [];
  for (const call of calls) {
    if (call.toolUseId !== undefined && call.toolUseId.length > 0) {
      const key = `${call.sessionId}\0${call.toolUseId}`;
      const existing = indexByKey.get(key);
      if (existing !== undefined) {
        const previous = collapsed[existing];
        if (previous !== undefined) collapsed[existing] = mergeCallRecords(previous, call);
        continue;
      }
      indexByKey.set(key, collapsed.length);
    }
    collapsed.push(call);
  }
  return collapsed;
}

function parentKey(call: ToolCallRecord): string | undefined {
  if (!isNestedCall(call) || call.toolUseId === undefined) return undefined;
  const rootId = rootCallId(call, "");
  if (rootId.length === 0) return undefined;
  return `${call.sessionId}\0${rootId}`;
}

function callKey(call: ToolCallRecord): string | undefined {
  if (call.toolUseId === undefined || call.toolUseId.length === 0) return undefined;
  return `${call.sessionId}\0${call.toolUseId}`;
}

function isCatalog(record: LedgerRecord): record is ToolsCatalogRecord {
  return record.type === "tools_catalog";
}

function isPolicyError(record: LedgerRecord): record is PolicyErrorRecord {
  return record.type === "policy_error";
}

/** Same estimator as catalog token counts, applied to result bytes. */
export function estTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / 4);
}

function isHookSource(source: string | undefined): boolean {
  return (source ?? "wrap").startsWith("hook:");
}

function avgTokens(total: number, calls: number): number {
  if (calls <= 0) return 0;
  return Math.round(total / calls);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Compact local time for human report output. JSON and the ledger stay ISO UTC. */
export function formatLocalTimestamp(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function countSessions(records: LedgerRecord[], calls: ToolCallRecord[]): number {
  const starts = records.filter((record) => record.type === "session_start").length;
  if (starts > 0) return starts;
  return new Set(calls.map((call) => call.sessionId)).size;
}

function toolLabel(server: string, tool: string): string {
  return `${server}/${tool}`;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

interface ToolLoadTotals {
  server: string;
  tool: string;
  calls: number;
  totalBytes: number;
  totalEstTokens: number;
  maxBytes: number;
  maxEstTokens: number;
}

function collectToolLoad(calls: ToolCallRecord[]): ToolLoadTotals[] {
  const buckets = new Map<string, ToolLoadTotals>();
  for (const call of calls) {
    const key = `${call.server}\0${call.tool}`;
    const tokens = estTokensFromBytes(call.resultBytes);
    const bucket = buckets.get(key) ?? {
      server: call.server,
      tool: call.tool,
      calls: 0,
      totalBytes: 0,
      totalEstTokens: 0,
      maxBytes: 0,
      maxEstTokens: 0,
    };
    bucket.calls += 1;
    bucket.totalBytes += call.resultBytes;
    bucket.totalEstTokens += tokens;
    bucket.maxBytes = Math.max(bucket.maxBytes, call.resultBytes);
    bucket.maxEstTokens = Math.max(bucket.maxEstTokens, tokens);
    buckets.set(key, bucket);
  }
  return [...buckets.values()].sort(
    (a, b) =>
      b.totalEstTokens - a.totalEstTokens || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool),
  );
}

/**
 * Deterministic next steps from report totals. No LLM, no network.
 * Empty means nothing in this window is actionable.
 */
export function buildSuggestions(input: {
  policyErrors: string[];
  secrets: SecretRow[];
  matched: MatchedCallRow[];
  nestedCalls: ToolCallRecord[];
  parentCalls: ToolCallRecord[];
  loadCalls: ToolCallRecord[];
  contextLoad: ContextLoad | null;
}): Suggestion[] {
  const suggestions: Suggestion[] = [];

  for (const message of input.policyErrors) {
    suggestions.push({
      kind: "policy_invalid",
      impact: 1100,
      server: null,
      tool: null,
      text: `Policy is invalid (${message}). Fix the policy file; rules were not enforced.`,
    });
  }

  const secretsByTool = new Map<
    string,
    { server: string; tool: string; count: number; unredacted: number; rules: Set<string> }
  >();
  for (const finding of input.secrets) {
    const key = `${finding.server}\0${finding.tool}`;
    const bucket = secretsByTool.get(key) ?? {
      server: finding.server,
      tool: finding.tool,
      count: 0,
      unredacted: 0,
      rules: new Set<string>(),
    };
    bucket.count += 1;
    if (!finding.redacted) bucket.unredacted += 1;
    bucket.rules.add(finding.ruleId);
    secretsByTool.set(key, bucket);
  }
  for (const bucket of secretsByTool.values()) {
    const rules = [...bucket.rules].sort().join(", ");
    const name = toolLabel(bucket.server, bucket.tool);
    const leak = `${bucket.count} ${plural(bucket.count, "secret")} (${rules})`;
    const text =
      bucket.unredacted > 0
        ? `${name} leaked ${leak}; ${bucket.unredacted} still unredacted. Add --redact-secrets to the hook command and rotate the exposed key.`
        : `${name} leaked ${leak}, all redacted in results. Rotate the exposed key.`;
    suggestions.push({
      kind: "secret",
      impact: (bucket.unredacted > 0 ? 1000 : 850) + bucket.count,
      server: bucket.server,
      tool: bucket.tool,
      text,
    });
  }

  const parents = new Map<string, ToolCallRecord>();
  for (const call of input.parentCalls) {
    const key = callKey(call);
    if (key !== undefined) parents.set(key, call);
  }

  const nestedErrors = new Map<
    string,
    { server: string; tool: string; parent: string | null; count: number }
  >();
  for (const call of input.nestedCalls) {
    if (!call.isError || call.decision === "deny") continue;
    const parent = parentKey(call) !== undefined ? parents.get(parentKey(call) ?? "") : undefined;
    const parentLabel = parent !== undefined ? toolLabel(parent.server, parent.tool) : null;
    const key = `${call.server}\0${call.tool}\0${parentLabel ?? ""}`;
    const bucket = nestedErrors.get(key) ?? {
      server: call.server,
      tool: call.tool,
      parent: parentLabel,
      count: 0,
    };
    bucket.count += 1;
    nestedErrors.set(key, bucket);
  }
  for (const bucket of nestedErrors.values()) {
    const name = toolLabel(bucket.server, bucket.tool);
    const where = bucket.parent !== null ? `${name} inside ${bucket.parent}` : name;
    suggestions.push({
      kind: "nested_error",
      impact: 700 + bucket.count,
      server: bucket.server,
      tool: bucket.tool,
      text: `${where} had ${bucket.count} nested ${plural(bucket.count, "error")}. Inspect that tool's in-sandbox failures.`,
    });
  }

  const matchesByRule = new Map<
    string,
    { server: string; tool: string; rule: string | null; decision: Decision; count: number }
  >();
  for (const row of input.matched) {
    if (row.decision !== "deny" && row.decision !== "warn" && row.decision !== "ask") continue;
    const rule = row.matchedRule !== undefined && row.matchedRule.length > 0 ? row.matchedRule : null;
    const key = `${row.server}\0${row.tool}\0${rule ?? ""}\0${row.decision}`;
    const bucket = matchesByRule.get(key) ?? {
      server: row.server,
      tool: row.tool,
      rule,
      decision: row.decision,
      count: 0,
    };
    bucket.count += 1;
    matchesByRule.set(key, bucket);
  }
  for (const bucket of matchesByRule.values()) {
    const name = toolLabel(bucket.server, bucket.tool);
    const times = `${bucket.count} ${plural(bucket.count, "time")}`;
    const ruleText = bucket.rule !== null ? `rule ${bucket.rule}` : "a policy rule (rule id not recorded)";
    const action =
      bucket.decision === "warn"
        ? "Tighten it to deny or narrow its pattern."
        : "Narrow its pattern or confirm those calls should stay blocked.";
    const impact = bucket.decision === "warn" ? 450 + bucket.count : 550 + bucket.count;
    suggestions.push({
      kind: "policy_match",
      impact,
      server: bucket.server,
      tool: bucket.tool,
      text: `${name} matched ${ruleText} ${times} (${bucket.decision}). ${action}`,
    });
  }

  const toolLoad = collectToolLoad(input.loadCalls);
  const oversizedTools = new Set<string>();
  for (const bucket of toolLoad) {
    if (bucket.maxBytes < OVERSIZED_RESULT_BYTES) continue;
    oversizedTools.add(`${bucket.server}\0${bucket.tool}`);
    const name = toolLabel(bucket.server, bucket.tool);
    suggestions.push({
      kind: "oversized_result",
      impact: 300 + bucket.maxEstTokens,
      server: bucket.server,
      tool: bucket.tool,
      text: `${name} returned ${bucket.maxBytes} bytes (${bucket.maxEstTokens} tok) in one call. Limit that tool's output or paginate.`,
    });
  }

  const totalTokens = input.contextLoad?.estTokens ?? 0;
  const totalBytes = input.contextLoad?.resultBytes ?? 0;
  if (totalTokens >= DOMINANT_MIN_TOKENS && totalBytes > 0) {
    for (const bucket of toolLoad) {
      const share = bucket.totalBytes / totalBytes;
      if (share < DOMINANT_CONTEXT_SHARE) continue;
      if (oversizedTools.has(`${bucket.server}\0${bucket.tool}`)) continue;
      const name = toolLabel(bucket.server, bucket.tool);
      const pct = Math.round(share * 100);
      suggestions.push({
        kind: "context_load",
        impact: 200 + pct,
        server: bucket.server,
        tool: bucket.tool,
        text: `${name} accounts for ${bucket.totalBytes} bytes (${pct}% of Context Load) across ${bucket.calls} ${plural(bucket.calls, "call")}. Limit its output, paginate, or disable it in that client.`,
      });
    }
  }

  const kindRank: Record<SuggestionKind, number> = {
    policy_invalid: 0,
    secret: 1,
    nested_error: 2,
    policy_match: 3,
    oversized_result: 4,
    context_load: 5,
  };
  suggestions.sort(
    (a, b) =>
      kindRank[a.kind] - kindRank[b.kind] ||
      b.impact - a.impact ||
      (a.server ?? "").localeCompare(b.server ?? "") ||
      (a.tool ?? "").localeCompare(b.tool ?? "") ||
      a.text.localeCompare(b.text),
  );
  return suggestions.slice(0, MAX_SUGGESTIONS);
}

export function buildReport(records: LedgerRecord[], filter: ReportFilter = {}): Report {
  const now = filter.now ?? Date.now();
  const sinceMs = filter.since !== undefined ? parseSince(filter.since, now) : undefined;
  const filtered = filterRecords(records, {
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(filter.server !== undefined ? { server: filter.server } : {}),
  });

  const policyErrors: string[] = [];
  const seenPolicyErrors = new Set<string>();
  for (const record of filtered) {
    if (!isPolicyError(record)) continue;
    if (seenPolicyErrors.has(record.message)) continue;
    seenPolicyErrors.add(record.message);
    policyErrors.push(record.message);
  }

  const calls = collapseCallsByToolUseId(filtered.filter(isToolCall));
  const presentIds = new Set<string>();
  for (const call of calls) {
    const key = callKey(call);
    if (key !== undefined) presentIds.add(key);
  }
  const nestedCalls: ToolCallRecord[] = [];
  const countedCalls: ToolCallRecord[] = [];
  for (const call of calls) {
    if (!isNestedCall(call)) {
      countedCalls.push(call);
      continue;
    }
    const parent = parentKey(call);
    if (parent !== undefined && presentIds.has(parent)) {
      nestedCalls.push(call);
      continue;
    }
    // Parent is missing: count the nested record as a top-level call so its
    // warn/deny/error is not dropped from the summary.
    countedCalls.push(call);
  }

  const summaryCalls = countedCalls;
  const nestedDenied = nestedCalls.filter((call) => call.decision === "deny").length;
  const nestedWarned = nestedCalls.filter((call) => call.decision === "warn").length;
  const nestedErrors = nestedCalls.filter((call) => call.isError && call.decision !== "deny").length;
  const forwarded = summaryCalls.filter((call) => call.decision !== "deny");

  const allowed = summaryCalls.filter((call) => call.decision === "allow").length;
  const denied = summaryCalls.filter((call) => call.decision === "deny").length;
  const warned = summaryCalls.filter((call) => call.decision === "warn").length;
  const errors = summaryCalls.filter((call) => call.isError && call.decision !== "deny").length;
  const sessions = countSessions(filtered, calls);

  const toolMap = new Map<string, ToolCallRecord[]>();
  for (const call of summaryCalls) {
    const key = `${call.server}\0${call.tool}`;
    const list = toolMap.get(key) ?? [];
    list.push(call);
    toolMap.set(key, list);
  }

  const topTools: ToolStat[] = [...toolMap.entries()].map(([key, list]) => {
    const [server, tool] = key.split("\0");
    const latencies = list.filter((call) => call.decision !== "deny").map((call) => call.durationMs);
    return {
      server: server ?? "",
      tool: tool ?? "",
      count: list.length,
      errors: list.filter((call) => call.isError && call.decision !== "deny").length,
      denied: list.filter((call) => call.decision === "deny").length,
      p50Ms: percentile(latencies, 50),
      avgEstTokens: avgTokens(
        list.reduce((sum, call) => sum + estTokensFromBytes(call.resultBytes), 0),
        list.length,
      ),
    };
  });
  topTools.sort((a, b) => b.count - a.count || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));

  const sourceCounts = new Map<string, number>();
  for (const call of summaryCalls) {
    const source = call.source ?? "wrap";
    sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1);
  }
  const sources = [...sourceCounts.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));

  const secrets: SecretRow[] = [];
  const secretIndex = new Map<string, number>();
  const matched: MatchedCallRow[] = [];
  const matchedIndex = new Map<string, number>();
  for (const [index, call] of calls.entries()) {
    const rootId = rootCallId(call, `anon:${index}`);
    if (call.decision !== "allow") {
      const preview = call.argPreview ?? "";
      const rule = call.matchedRule ?? "";
      const key = `${call.sessionId}\0${rootId}\0${call.decision}\0${rule}\0${preview}`;
      const existing = matchedIndex.get(key);
      if (existing === undefined) {
        const row: MatchedCallRow = {
          ts: call.ts,
          sessionId: call.sessionId,
          server: call.server,
          tool: call.tool,
          decision: call.decision,
        };
        if (call.matchedRule !== undefined) row.matchedRule = call.matchedRule;
        if (call.argPreview !== undefined) row.argPreview = call.argPreview;
        matchedIndex.set(key, matched.length);
        matched.push(row);
      } else {
        const row = matched[existing];
        if (row !== undefined) {
          if (row.matchedRule === undefined && call.matchedRule !== undefined) row.matchedRule = call.matchedRule;
          if (row.argPreview === undefined && call.argPreview !== undefined) row.argPreview = call.argPreview;
        }
      }
    }
    for (const finding of call.secretFindings) {
      const redacted = finding.redacted === true ? "1" : "0";
      const key = `${call.sessionId}\0${rootId}\0${finding.ruleId}\0${finding.preview}\0${finding.direction}\0${redacted}`;
      const existing = secretIndex.get(key);
      if (existing === undefined) {
        const secret: SecretRow = {
          ts: call.ts,
          sessionId: call.sessionId,
          server: call.server,
          tool: call.tool,
          direction: finding.direction,
          ruleId: finding.ruleId,
          preview: finding.preview,
          redacted: finding.redacted === true,
        };
        if (call.argPreview !== undefined) secret.argPreview = call.argPreview;
        secretIndex.set(key, secrets.length);
        secrets.push(secret);
        continue;
      }
      const secret = secrets[existing];
      if (secret === undefined) continue;
      if (secret.argPreview === undefined && call.argPreview !== undefined) secret.argPreview = call.argPreview;
    }
  }

  const hookMode = calls.length > 0 && calls.every((call) => isHookSource(call.source));
  // Orphan nested calls are counted as top-level, so their bytes join Context Load.
  const loadCalls = countedCalls.filter((call) => typeof call.resultBytes === "number");
  const nestedLoadCalls = nestedCalls.filter((call) => typeof call.resultBytes === "number");
  const nestedResultBytes = nestedLoadCalls.reduce((sum, call) => sum + call.resultBytes, 0);
  let contextLoad: ContextLoad | null = null;
  if (loadCalls.length > 0 || nestedLoadCalls.length > 0) {
    const resultBytes = loadCalls.reduce((sum, call) => sum + call.resultBytes, 0);
    const toolLoad = new Map<string, { server: string; tool: string; tokens: number[] }>();
    const sessionLoad = new Map<string, number>();
    const heaviest: ContextLoadCall[] = [];
    for (const call of loadCalls) {
      const tokens = estTokensFromBytes(call.resultBytes);
      const key = `${call.server}\0${call.tool}`;
      const bucket = toolLoad.get(key) ?? { server: call.server, tool: call.tool, tokens: [] };
      bucket.tokens.push(tokens);
      toolLoad.set(key, bucket);
      sessionLoad.set(call.sessionId, (sessionLoad.get(call.sessionId) ?? 0) + tokens);
      if (call.resultBytes > 0) {
        heaviest.push({
          ts: call.ts,
          sessionId: call.sessionId,
          server: call.server,
          tool: call.tool,
          estTokens: tokens,
        });
      }
    }
    const tools: ContextLoadTool[] = [...toolLoad.values()]
      .map((bucket) => {
        const totalEstTokens = bucket.tokens.reduce((sum, value) => sum + value, 0);
        return {
          server: bucket.server,
          tool: bucket.tool,
          calls: bucket.tokens.length,
          totalEstTokens,
          avgEstTokens: avgTokens(totalEstTokens, bucket.tokens.length),
          maxEstTokens: bucket.tokens.reduce((max, value) => Math.max(max, value), 0),
        };
      })
      .sort(
        (a, b) =>
          b.totalEstTokens - a.totalEstTokens || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool),
      )
      .slice(0, 10);
    const loadSessions: ContextLoadSession[] = [...sessionLoad.entries()]
      .map(([sessionId, estTokens]) => ({ sessionId, estTokens }))
      .sort((a, b) => b.estTokens - a.estTokens || a.sessionId.localeCompare(b.sessionId))
      .slice(0, 5);
    heaviest.sort(
      (a, b) =>
        b.estTokens - a.estTokens || a.ts.localeCompare(b.ts) || a.sessionId.localeCompare(b.sessionId),
    );
    contextLoad = {
      resultBytes,
      estTokens: estTokensFromBytes(resultBytes),
      nestedResultBytes,
      nestedCalls: nestedLoadCalls.length,
      tools,
      sessions: loadSessions,
      heaviest: heaviest.slice(0, 5),
    };
  }

  const catalogs = new Map<string, ToolsCatalogRecord>();
  for (const record of filtered) {
    if (!isCatalog(record)) continue;
    const prev = catalogs.get(record.server);
    if (!prev || Date.parse(record.ts) >= Date.parse(prev.ts)) {
      catalogs.set(record.server, record);
    }
  }

  const callsByServerTool = new Map<string, number>();
  for (const call of calls) {
    const key = `${call.server}\0${call.tool}`;
    callsByServerTool.set(key, (callsByServerTool.get(key) ?? 0) + 1);
  }

  const context: ContextServer[] = [...catalogs.values()]
    .sort((a, b) => a.server.localeCompare(b.server))
    .map((catalog) => {
      const bloated = catalog.tools
        .filter((tool) => tool.estTokens > BLOAT_TOKEN_THRESHOLD)
        .map((tool) => ({ name: tool.name, estTokens: tool.estTokens, bytes: tool.bytes }))
        .sort((a, b) => b.estTokens - a.estTokens || a.name.localeCompare(b.name));
      const unused = catalog.tools
        .filter((tool) => (callsByServerTool.get(`${catalog.server}\0${tool.name}`) ?? 0) === 0)
        .map((tool) => ({ name: tool.name, estTokens: tool.estTokens }))
        .sort((a, b) => b.estTokens - a.estTokens || a.name.localeCompare(b.name));
      const reclaimableTokens = unused.reduce((sum, tool) => sum + tool.estTokens, 0);
      const schemaTokensPerTurn = catalog.tools.reduce((sum, tool) => sum + tool.estTokens, 0);
      const schemaBytes = catalog.tools.reduce((sum, tool) => sum + tool.bytes, 0);
      return {
        server: catalog.server,
        toolCount: catalog.tools.length,
        schemaTokensPerTurn,
        schemaBytes,
        bloated,
        unused,
        reclaimableTokens,
        duplicates: catalog.duplicates,
      };
    });

  return {
    version: VERSION,
    generatedAt: new Date(now).toISOString(),
    window: {
      since: sinceMs !== undefined ? new Date(sinceMs).toISOString() : null,
      sinceLabel: filter.since ?? null,
      server: filter.server ?? null,
    },
    summary: {
      sessions,
      total: summaryCalls.length,
      nested: nestedCalls.length,
      nestedDenied,
      nestedWarned,
      nestedErrors,
      allowed,
      denied,
      warned,
      errors,
      latencyMs: {
        p50: percentile(
          forwarded.map((call) => call.durationMs),
          50,
        ),
        p95: percentile(
          forwarded.map((call) => call.durationMs),
          95,
        ),
      },
      hookMode,
      topTools,
      sources,
    },
    secrets,
    matched,
    contextLoad,
    context,
    policyErrors,
    suggestions: buildSuggestions({
      policyErrors,
      secrets,
      matched,
      nestedCalls,
      parentCalls: countedCalls,
      loadCalls,
      contextLoad,
    }),
  };
}

function pad(value: string | number, width: number, align: "left" | "right" = "right"): string {
  const text = String(value);
  if (text.length >= width) return text;
  const gap = " ".repeat(width - text.length);
  return align === "left" ? `${text}${gap}` : `${gap}${text}`;
}

function ms(value: number | null): string {
  return value === null ? "n/a" : `${value}ms`;
}

export function formatReport(report: Report, ledgerPath: string): string {
  const lines: string[] = [];
  for (const message of report.policyErrors) {
    lines.push(`⚠ policy invalid: ${message} — rules NOT enforced`);
  }
  if (report.policyErrors.length > 0) lines.push("");
  lines.push(`agent-tool-ledger ${report.version}`);
  lines.push("");
  lines.push(`window:   ${report.window.sinceLabel ? `last ${report.window.sinceLabel}` : "all time"}`);
  lines.push(`server:   ${report.window.server ?? "all"}`);
  lines.push(`sessions: ${report.summary.sessions}`);
  lines.push(`ledger:   ${ledgerPath}`);
  lines.push("");
  lines.push("Call Summary");
  lines.push(`  calls     ${report.summary.total}`);
  if (report.summary.nested > 0) {
    const parts: string[] = [];
    if (report.summary.nestedDenied > 0) parts.push(`${report.summary.nestedDenied} denied`);
    if (report.summary.nestedWarned > 0) parts.push(`${report.summary.nestedWarned} warned`);
    if (report.summary.nestedErrors > 0) {
      parts.push(`${report.summary.nestedErrors} ${report.summary.nestedErrors === 1 ? "error" : "errors"}`);
    }
    const status = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    lines.push(`  nested    ${report.summary.nested}   in-sandbox, not counted in calls${status}`);
  }
  lines.push(`  allowed   ${report.summary.allowed}`);
  lines.push(`  denied    ${report.summary.denied}`);
  lines.push(`  warned    ${report.summary.warned}`);
  lines.push(`  errors    ${report.summary.errors}`);
  if (report.summary.hookMode) {
    lines.push("  latency   n/a (hook mode)");
  } else {
    lines.push(`  latency   p50 ${ms(report.summary.latencyMs.p50)}   p95 ${ms(report.summary.latencyMs.p95)}`);
  }
  lines.push("");
  if (report.summary.topTools.length === 0) {
    lines.push("  top tools  none");
  } else {
    lines.push("  top tools");
    const metricHeader = report.summary.hookMode ? "avg tok" : "p50";
    lines.push(
      `  ${pad("tool", 28, "left")} ${pad("calls", 5)} ${pad(metricHeader, 7)} ${pad("err", 4)} ${pad("deny", 4)}`,
    );
    for (const tool of report.summary.topTools.slice(0, 12)) {
      const name = `${tool.server}/${tool.tool}`;
      const label = name.length > 28 ? `${name.slice(0, 25)}...` : name;
      const metric = report.summary.hookMode ? String(tool.avgEstTokens) : ms(tool.p50Ms);
      lines.push(
        `  ${pad(label, 28, "left")} ${pad(tool.count, 5)} ${pad(metric, 7)} ${pad(tool.errors, 4)} ${pad(tool.denied, 4)}`,
      );
    }
  }
  if (report.summary.sources.length > 0) {
    lines.push("");
    lines.push("  sources");
    for (const row of report.summary.sources) {
      lines.push(`  ${pad(row.source, 28, "left")} ${pad(row.count, 5)}`);
    }
  }

  lines.push("");
  lines.push("Secret Leak Findings");
  if (report.secrets.length === 0) {
    lines.push("  none");
  } else {
    lines.push(
      `  ${pad("direction", 9, "left")} ${pad("rule", 20, "left")} ${pad("preview", 22, "left")} tool`,
    );
    for (const finding of report.secrets.slice(0, 20)) {
      const tool = `${finding.server}/${finding.tool}`;
      const flag = finding.redacted ? " redacted" : "";
      lines.push(
        `  ${pad(finding.direction, 9, "left")} ${pad(finding.ruleId, 20, "left")} ${pad(finding.preview, 22, "left")} ${tool}${flag}`,
      );
      if (finding.argPreview !== undefined) {
        lines.push(`           args  ${finding.argPreview}`);
      }
    }
    if (report.secrets.length > 20) {
      lines.push(`  … and ${report.secrets.length - 20} more`);
    }
  }

  lines.push("");
  lines.push("Matched Calls");
  if (report.matched.length === 0) {
    lines.push("  none");
  } else {
    lines.push(`  ${pad("decision", 8, "left")} ${pad("tool", 28, "left")} preview`);
    for (const row of report.matched.slice(0, 20)) {
      const name = `${row.server}/${row.tool}`;
      const label = name.length > 28 ? `${name.slice(0, 25)}...` : name;
      const preview = row.argPreview ?? "";
      lines.push(`  ${pad(row.decision, 8, "left")} ${pad(label, 28, "left")} ${preview}`.trimEnd());
    }
    if (report.matched.length > 20) {
      lines.push(`  … and ${report.matched.length - 20} more`);
    }
  }

  lines.push("");
  lines.push("Context Load");
  if (report.contextLoad === null) {
    lines.push("  none");
  } else {
    const load = report.contextLoad;
    lines.push(`  results   ${load.resultBytes} bytes   ${load.estTokens} tok`);
    if (load.nestedCalls > 0 || load.nestedResultBytes > 0) {
      lines.push(`  nested    ${load.nestedResultBytes} bytes   in-sandbox, excluded from tokens`);
    }
    if (load.tools.length > 0) {
      lines.push("  top tools");
      lines.push(
        `  ${pad("tool", 28, "left")} ${pad("calls", 5)} ${pad("total", 8)} ${pad("avg", 7)} ${pad("max", 7)}`,
      );
      for (const tool of load.tools) {
        const name = `${tool.server}/${tool.tool}`;
        const label = name.length > 28 ? `${name.slice(0, 25)}...` : name;
        lines.push(
          `  ${pad(label, 28, "left")} ${pad(tool.calls, 5)} ${pad(tool.totalEstTokens, 8)} ${pad(tool.avgEstTokens, 7)} ${pad(tool.maxEstTokens, 7)}`,
        );
      }
    }
    if (load.sessions.length > 0) {
      lines.push("  sessions");
      for (const session of load.sessions) {
        const label = session.sessionId.length > 28 ? `${session.sessionId.slice(0, 25)}...` : session.sessionId;
        lines.push(`  ${pad(label, 28, "left")} ${pad(session.estTokens, 8)} tok`);
      }
    }
    if (load.heaviest.length > 0) {
      lines.push("  heaviest calls");
      for (const call of load.heaviest) {
        lines.push(
          `  ${formatLocalTimestamp(call.ts)}  ${call.sessionId}  ${call.server}/${call.tool}  ${call.estTokens} tok`,
        );
      }
    }
  }

  lines.push("");
  lines.push("Context Budget");
  if (report.context.length === 0) {
    lines.push("  none");
  } else {
    for (const server of report.context) {
      lines.push(
        `  ${server.server}  ${server.toolCount} tools  ${server.schemaTokensPerTurn} tok/turn  reclaim ${server.reclaimableTokens} tok/turn`,
      );
      if (server.bloated.length > 0) {
        lines.push("    bloated");
        for (const tool of server.bloated.slice(0, 12)) {
          lines.push(`      ${pad(tool.name, 28, "left")} ${pad(tool.estTokens, 6)} tok`);
        }
      }
      if (server.unused.length > 0) {
        lines.push("    unused");
        for (const tool of server.unused.slice(0, 12)) {
          lines.push(`      ${pad(tool.name, 28, "left")} ${pad(tool.estTokens, 6)} tok`);
        }
        if (server.unused.length > 12) {
          lines.push(`      … and ${server.unused.length - 12} more`);
        }
      }
      if (server.duplicates.length > 0) {
        lines.push("    duplicates");
        for (const group of server.duplicates) {
          lines.push(`      ${group.kind} ${group.value}  →  ${group.tools.join(", ")}`);
        }
      }
    }
  }

  lines.push("");
  lines.push("Suggestions");
  if (report.suggestions.length === 0) {
    lines.push(
      "  none — no secrets, policy matches, nested errors, oversized results, or dominant context load in this window",
    );
  } else {
    for (const suggestion of report.suggestions) {
      lines.push(`  ${suggestion.text}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
