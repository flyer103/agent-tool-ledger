import { VERBOSE_TOKEN_THRESHOLD } from '../domain/budget.js';
import type {
  LeakRecord,
  LedgerRecord,
  ToolCallRecord,
  ToolsListRecord,
} from '../domain/records.js';

export interface ToolStat {
  server: string;
  tool: string;
  calls: number;
  avgMs: number | null;
  p95Ms: number | null;
}

export interface LeakRow {
  ts: string;
  server: string;
  tool: string;
  redacted: boolean;
  arguments: LeakRecord[];
  result: LeakRecord[];
}

export interface BudgetTool {
  name: string;
  estimatedTokens: number;
  calls: number;
  verbose: boolean;
  unused: boolean;
}

export interface ServerBudget {
  server: string;
  toolCount: number;
  estimatedTokens: number;
  verboseCount: number;
  unusedCount: number;
  tools: BudgetTool[];
}

export interface FlaggedTool {
  server: string;
  tool: string;
  estimatedTokens: number;
  verbose: boolean;
  unused: boolean;
}

export interface ReportModel {
  ledgerPath: string;
  sinceLabel: string | null;
  sinceIso: string | null;
  server: string | null;
  skippedLines: number;
  verboseTokenThreshold: number;
  calls: {
    total: number;
    allow: number;
    deny: number;
    confirm: number;
    forwarded: number;
    blocked: number;
    confirmApproved: number;
    confirmBlocked: number;
  };
  secretLeakAlerts: number;
  proxySessions: number;
  topByCount: ToolStat[];
  topByLatency: ToolStat[];
  leaks: LeakRow[];
  budget: ServerBudget[];
  flagged: FlaggedTool[];
}

const TOP_N = 10;

export function parseSince(input: string, now = Date.now()): Date {
  const relative = /^(\d+)(m|h|d|w)$/.exec(input.trim());
  const amount = relative?.[1];
  const unit = relative?.[2];
  if (amount !== undefined && unit !== undefined) {
    const n = Number(amount);
    const ms =
      unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 7 * 86_400_000;
    return new Date(now - n * ms);
  }
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid --since value "${input}". Use 30m, 24h, 7d, 2w, or an ISO date.`);
  }
  return date;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length, Math.max(1, rank)) - 1;
  return sorted[index] ?? null;
}

export function average(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return Math.round(sum / values.length);
}

export function buildReport(input: {
  ledgerPath: string;
  records: LedgerRecord[];
  skippedLines: number;
  since: Date | null;
  sinceLabel: string | null;
  server: string | null;
}): ReportModel {
  const calls: ToolCallRecord[] = [];
  const lists: ToolsListRecord[] = [];
  let proxySessions = 0;

  for (const record of input.records) {
    if (input.server && record.server !== input.server) continue;
    if (record.type === 'tools_list') {
      lists.push(record);
      continue;
    }
    if (!inWindow(record.ts, input.since)) continue;
    if (record.type === 'session') {
      if (record.event === 'start') proxySessions += 1;
      continue;
    }
    calls.push(record);
  }

  const byTool = new Map<
    string,
    { server: string; tool: string; calls: number; latencies: number[] }
  >();
  let allow = 0;
  let deny = 0;
  let confirm = 0;
  let forwarded = 0;
  let blocked = 0;
  let confirmApproved = 0;
  let confirmBlocked = 0;
  const leaks: LeakRow[] = [];

  for (const call of calls) {
    if (call.effect === 'allow') allow += 1;
    else if (call.effect === 'deny') deny += 1;
    else confirm += 1;
    if (call.outcome === 'forwarded') forwarded += 1;
    else blocked += 1;
    if (call.effect === 'confirm' && call.outcome === 'forwarded') confirmApproved += 1;
    if (call.effect === 'confirm' && call.outcome === 'blocked') confirmBlocked += 1;

    const key = toolKey(call.server, call.tool);
    const stat = byTool.get(key) ?? {
      server: call.server,
      tool: call.tool,
      calls: 0,
      latencies: [],
    };
    stat.calls += 1;
    if (call.outcome === 'forwarded' && typeof call.latencyMs === 'number') {
      stat.latencies.push(call.latencyMs);
    }
    byTool.set(key, stat);

    if (call.suspectedLeaks.length > 0) {
      leaks.push({
        ts: call.ts,
        server: call.server,
        tool: call.tool,
        redacted: call.redacted,
        arguments: call.suspectedLeaks.filter((leak) => leak.location === 'arguments'),
        result: call.suspectedLeaks.filter((leak) => leak.location === 'result'),
      });
    }
  }

  const stats = [...byTool.values()].map((stat) => ({
    server: stat.server,
    tool: stat.tool,
    calls: stat.calls,
    avgMs: average(stat.latencies),
    p95Ms: percentile(stat.latencies, 95),
  }));

  const topByCount = [...stats].sort(compareCount).slice(0, TOP_N);
  const topByLatency = [...stats]
    .filter((stat) => stat.avgMs !== null)
    .sort(compareLatency)
    .slice(0, TOP_N);

  const callCounts = new Map<string, number>();
  for (const stat of stats) {
    callCounts.set(toolKey(stat.server, stat.tool), stat.calls);
  }

  const latestLists = new Map<string, ToolsListRecord>();
  for (const list of lists) {
    const current = latestLists.get(list.server);
    if (!current || list.ts >= current.ts) latestLists.set(list.server, list);
  }

  const budget: ServerBudget[] = [...latestLists.values()]
    .sort((a, b) => a.server.localeCompare(b.server))
    .map((list) => {
      const tools: BudgetTool[] = list.tools
        .filter((tool) => typeof tool.name === 'string')
        .map((tool) => {
          const tokens = typeof tool.estimatedTokens === 'number' ? tool.estimatedTokens : 0;
          const used = callCounts.get(toolKey(list.server, tool.name)) ?? 0;
          return {
            name: tool.name,
            estimatedTokens: tokens,
            calls: used,
            verbose: tokens >= VERBOSE_TOKEN_THRESHOLD,
            unused: used === 0,
          };
        })
        .sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name));
      return {
        server: list.server,
        toolCount: tools.length,
        estimatedTokens: tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0),
        verboseCount: tools.filter((tool) => tool.verbose).length,
        unusedCount: tools.filter((tool) => tool.unused).length,
        tools,
      };
    });

  const flagged: FlaggedTool[] = budget
    .flatMap((server) =>
      server.tools
        .filter((tool) => tool.verbose || tool.unused)
        .map((tool) => ({
          server: server.server,
          tool: tool.name,
          estimatedTokens: tool.estimatedTokens,
          verbose: tool.verbose,
          unused: tool.unused,
        })),
    )
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.tool.localeCompare(b.tool));

  return {
    ledgerPath: input.ledgerPath,
    sinceLabel: input.sinceLabel,
    sinceIso: input.since ? input.since.toISOString() : null,
    server: input.server,
    skippedLines: input.skippedLines,
    verboseTokenThreshold: VERBOSE_TOKEN_THRESHOLD,
    calls: {
      total: calls.length,
      allow,
      deny,
      confirm,
      forwarded,
      blocked,
      confirmApproved,
      confirmBlocked,
    },
    secretLeakAlerts: leaks.length,
    proxySessions,
    topByCount,
    topByLatency,
    leaks,
    budget,
    flagged,
  };
}

function inWindow(ts: string, since: Date | null): boolean {
  if (!since) return true;
  const time = Date.parse(ts);
  return !Number.isNaN(time) && time >= since.getTime();
}

function toolKey(server: string, tool: string): string {
  return `${server}\0${tool}`;
}

function compareCount(a: ToolStat, b: ToolStat): number {
  return (
    b.calls - a.calls ||
    (b.avgMs ?? -1) - (a.avgMs ?? -1) ||
    `${a.server}/${a.tool}`.localeCompare(`${b.server}/${b.tool}`)
  );
}

function compareLatency(a: ToolStat, b: ToolStat): number {
  return (
    (b.avgMs ?? -1) - (a.avgMs ?? -1) ||
    b.calls - a.calls ||
    `${a.server}/${a.tool}`.localeCompare(`${b.server}/${b.tool}`)
  );
}
