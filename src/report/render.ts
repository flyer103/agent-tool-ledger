import type { FlaggedTool, LeakRow, ReportModel, ToolStat } from './aggregate.js';

export function renderText(report: ReportModel): string {
  const lines: string[] = [
    'agent-tool-ledger report',
    `ledger: ${report.ledgerPath}`,
    report.sinceLabel ? `window: ${report.sinceLabel} (since ${report.sinceIso})` : 'window: all',
    `server: ${report.server ?? 'all'}`,
    '',
    `calls: ${formatInt(report.calls.total)}`,
    `effects: allow ${formatInt(report.calls.allow)}, deny ${formatInt(report.calls.deny)}, confirm ${formatInt(report.calls.confirm)}`,
    `outcomes: forwarded ${formatInt(report.calls.forwarded)}, blocked ${formatInt(report.calls.blocked)}`,
    `confirmations: approved ${formatInt(report.calls.confirmApproved)}, blocked ${formatInt(report.calls.confirmBlocked)}`,
    `secret leak alerts: ${formatInt(report.secretLeakAlerts)}`,
    `proxy sessions: ${formatInt(report.proxySessions)}`,
    '',
    'top tools by calls',
    ...renderToolTable(report.topByCount),
    '',
    'top tools by avg latency',
    '  forwarded calls only',
    ...renderToolTable(report.topByLatency),
    '',
    'secret leak alerts',
    ...renderLeaks(report.leaks),
    '',
    'MCP context budget',
    '  tokens ≈ ceil(utf-8 bytes of each tool definition / 4)',
    `  verbose ≥ ${formatInt(report.verboseTokenThreshold)} tokens`,
    '  schemas: latest tools/list per server (not limited by --since)',
  ];

  if (report.budget.length === 0) {
    lines.push('  no tools/list snapshots in the ledger yet');
  } else {
    for (const server of report.budget) {
      lines.push(
        `  ${server.server}  tools ${formatInt(server.toolCount)}  tokens ${formatInt(server.estimatedTokens)}  verbose ${formatInt(server.verboseCount)}  unused ${formatInt(server.unusedCount)}`,
      );
    }
  }

  lines.push('', 'flagged', ...renderFlagged(report.flagged));
  if (report.skippedLines > 0) {
    lines.push('', `skipped ledger lines: ${formatInt(report.skippedLines)}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderJson(report: ReportModel): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function renderToolTable(stats: ToolStat[]): string[] {
  if (stats.length === 0) return ['  none'];
  const rows = stats.map((stat) => ({
    tool: `${stat.server}/${stat.tool}`,
    calls: formatInt(stat.calls),
    avg: stat.avgMs === null ? '-' : formatInt(stat.avgMs),
    p95: stat.p95Ms === null ? '-' : formatInt(stat.p95Ms),
  }));
  const toolWidth = Math.min(48, Math.max(20, ...rows.map((row) => row.tool.length)));
  const header = `  ${pad('tool', toolWidth, 'left')}  ${pad('calls', 7, 'right')}  ${pad('avg ms', 8, 'right')}  ${pad('p95 ms', 8, 'right')}`;
  const body = rows.map(
    (row) =>
      `  ${pad(clip(row.tool, toolWidth), toolWidth, 'left')}  ${pad(row.calls, 7, 'right')}  ${pad(row.avg, 8, 'right')}  ${pad(row.p95, 8, 'right')}`,
  );
  return [header, ...body];
}

function renderLeaks(leaks: LeakRow[]): string[] {
  if (leaks.length === 0) return ['  none'];
  return leaks.slice(0, 20).map((leak) => {
    const parts: string[] = [];
    if (leak.arguments.length > 0) parts.push(`arguments: ${formatLeakList(leak.arguments)}`);
    if (leak.result.length > 0) parts.push(`result: ${formatLeakList(leak.result)}`);
    const redacted = leak.redacted ? 'redacted' : 'not redacted';
    return `  ${leak.ts}  ${leak.server}/${leak.tool}  ${parts.join('  ')}  ${redacted}`;
  });
}

function renderFlagged(flagged: FlaggedTool[]): string[] {
  if (flagged.length === 0) return ['  none'];
  const shown = flagged.slice(0, 30).map((tool) => {
    const labels = [tool.verbose ? 'verbose' : null, tool.unused ? 'unused' : null].filter(
      (label): label is string => label !== null,
    );
    return `  ${tool.server}/${tool.tool}  ${formatInt(tool.estimatedTokens)} tok  ${labels.join(', ')}`;
  });
  if (flagged.length > 30) shown.push(`  ... ${flagged.length - 30} more`);
  return shown;
}

function formatLeakList(leaks: Array<{ type: string; count: number }>): string {
  return leaks.map((leak) => `${leak.type} x${leak.count}`).join(', ');
}

export function formatInt(value: number): string {
  const sign = value < 0 ? '-' : '';
  return (
    sign +
    Math.abs(value)
      .toString()
      .replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  );
}

function pad(value: string, width: number, align: 'left' | 'right'): string {
  if (value.length >= width) return value;
  const space = ' '.repeat(width - value.length);
  return align === 'left' ? value + space : space + value;
}

function clip(value: string, width: number): string {
  if (value.length <= width) return value;
  return `${value.slice(0, Math.max(0, width - 3))}...`;
}
