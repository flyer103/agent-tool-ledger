import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { estimateTokens, measureTool, VERBOSE_TOKEN_THRESHOLD } from '../src/domain/budget.js';
import type { LedgerRecord, ToolCallRecord } from '../src/domain/records.js';
import { average, buildReport, parseSince, percentile } from '../src/report/aggregate.js';
import { renderJson, renderText } from '../src/report/render.js';

describe('context budget math', () => {
  it('estimates tokens as ceil(bytes / 4) from the full tool definition', () => {
    assert.equal(estimateTokens(0), 0);
    assert.equal(estimateTokens(1), 1);
    assert.equal(estimateTokens(4), 1);
    assert.equal(estimateTokens(5), 2);
    const measured = measureTool({
      name: 'verbose_unused',
      description: 'V'.repeat(4000),
      inputSchema: { type: 'object' },
    });
    assert.equal(measured.estimatedTokens, estimateTokens(measured.definitionBytes));
    assert.equal(measured.estimatedTokens >= VERBOSE_TOKEN_THRESHOLD, true);
  });
});

describe('report aggregation', () => {
  it('counts effects, latency, leaks, and flags verbose or unused tools', () => {
    const records: LedgerRecord[] = [
      session('2026-12-28T00:00:00.000Z'),
      {
        v: 1,
        ts: '2026-12-28T00:00:01.000Z',
        type: 'tools_list',
        server: 'mock',
        tools: [tool('echo', 20), tool('verbose_unused', 2100), tool('quiet_unused', 40)],
      },
      call('2026-12-28T00:00:02.000Z', 'echo', 'allow', 'forwarded', 10),
      call('2026-12-28T00:00:03.000Z', 'echo', 'allow', 'forwarded', 20),
      call('2026-12-28T00:00:04.000Z', 'echo', 'allow', 'forwarded', 30),
      call('2026-12-28T00:00:05.000Z', 'echo', 'allow', 'forwarded', 40),
      call('2026-12-28T00:00:06.000Z', 'echo', 'allow', 'forwarded', 100),
      call('2026-12-28T00:00:07.000Z', 'danger', 'deny', 'blocked'),
      {
        ...call('2026-12-28T00:00:08.000Z', 'leak', 'allow', 'forwarded', 15),
        redacted: true,
        suspectedLeaks: [{ type: 'github_token', location: 'result', count: 1 }],
      },
      call('2026-12-28T00:00:09.000Z', 'ship_it', 'confirm', 'blocked'),
    ];
    const report = buildReport({
      ledgerPath: '/tmp/ledger.jsonl',
      records,
      skippedLines: 2,
      since: null,
      sinceLabel: null,
      server: null,
    });
    assert.equal(report.calls.total, 8);
    assert.equal(report.calls.allow, 6);
    assert.equal(report.calls.deny, 1);
    assert.equal(report.calls.confirm, 1);
    assert.equal(report.calls.forwarded, 6);
    assert.equal(report.calls.blocked, 2);
    assert.equal(report.secretLeakAlerts, 1);
    assert.equal(report.proxySessions, 1);
    assert.equal(report.topByCount[0]?.tool, 'echo');
    assert.equal(report.topByCount[0]?.calls, 5);
    assert.equal(report.topByCount[0]?.avgMs, average([10, 20, 30, 40, 100]));
    assert.equal(report.topByCount[0]?.p95Ms, percentile([10, 20, 30, 40, 100], 95));
    assert.equal(report.topByCount[0]?.p95Ms, 100);
    assert.equal(report.topByCount[0]?.avgMs, 40);
    const verbose = report.budget[0]?.tools.find((entry) => entry.name === 'verbose_unused');
    const quiet = report.budget[0]?.tools.find((entry) => entry.name === 'quiet_unused');
    const echo = report.budget[0]?.tools.find((entry) => entry.name === 'echo');
    assert.equal(verbose?.verbose, true);
    assert.equal(verbose?.unused, true);
    assert.equal(quiet?.verbose, false);
    assert.equal(quiet?.unused, true);
    assert.equal(echo?.unused, false);
    assert.equal(
      report.flagged.some(
        (entry) => entry.tool === 'verbose_unused' && entry.verbose && entry.unused,
      ),
      true,
    );

    const text = renderText(report);
    assert.match(text, /MCP context budget/);
    assert.match(text, /effects: allow 6, deny 1, confirm 1/);
    assert.match(text, /verbose_unused/);
    assert.match(text, /github_token x1/);
    assert.match(text, /skipped ledger lines: 2/);
    const json = JSON.parse(renderJson(report)) as { calls: { total: number } };
    assert.equal(json.calls.total, 8);
  });

  it('applies --since to calls and still uses the latest schema snapshot', () => {
    const now = Date.parse('2026-12-28T00:00:00.000Z');
    assert.equal(parseSince('7d', now).toISOString(), '2026-12-21T00:00:00.000Z');
    assert.equal(parseSince('24h', now).toISOString(), '2026-12-27T00:00:00.000Z');
    assert.equal(parseSince('30m', now).toISOString(), '2026-12-27T23:30:00.000Z');
    assert.equal(parseSince('2w', now).toISOString(), '2026-12-14T00:00:00.000Z');
    assert.equal(parseSince('2026-12-01').toISOString(), '2026-12-01T00:00:00.000Z');
    assert.throws(() => parseSince('yesterday'), /Invalid --since/);

    const report = buildReport({
      ledgerPath: '/tmp/ledger.jsonl',
      records: [
        {
          v: 1,
          ts: '2020-01-01T00:00:00.000Z',
          type: 'tools_list',
          server: 'mock',
          tools: [tool('echo', 20)],
        },
        call('2020-01-02T00:00:00.000Z', 'echo', 'allow', 'forwarded', 5),
        call('2026-12-28T00:00:00.000Z', 'echo', 'allow', 'forwarded', 8),
      ],
      skippedLines: 0,
      since: parseSince('1d', now),
      sinceLabel: '1d',
      server: 'mock',
    });
    assert.equal(report.calls.total, 1);
    assert.equal(report.budget[0]?.tools[0]?.name, 'echo');
    assert.equal(report.budget[0]?.tools[0]?.calls, 1);
    assert.equal(report.budget[0]?.tools[0]?.unused, false);
    const text = renderText(report);
    assert.match(text, /window: 1d/);
    assert.match(text, /server: mock/);
  });
});

function tool(name: string, estimatedTokens: number) {
  return {
    name,
    descriptionBytes: estimatedTokens,
    schemaBytes: 0,
    definitionBytes: estimatedTokens * 4,
    estimatedTokens,
  };
}

function session(ts: string): LedgerRecord {
  return { v: 1, ts, type: 'session', event: 'start', server: 'mock' };
}

function call(
  ts: string,
  toolName: string,
  effect: 'allow' | 'deny' | 'confirm',
  outcome: 'forwarded' | 'blocked',
  latencyMs?: number,
): ToolCallRecord {
  return {
    v: 1,
    ts,
    type: 'tool_call',
    server: 'mock',
    tool: toolName,
    effect,
    outcome,
    via: 'rule',
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    argsBytes: 2,
    argumentKeys: [],
    suspectedLeaks: [],
    redacted: false,
  };
}
