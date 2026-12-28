import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ToolCallRecord } from '../src/domain/records.js';
import { scanValue } from '../src/domain/secrets.js';
import { LedgerWriter, readLedger } from '../src/infra/ledger-store.js';

const SECRET = 'AKIAIOSFODNN7EXAMPLE';

describe('jsonl ledger', () => {
  it('appends records and skips malformed lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
    const file = join(dir, 'ledger.jsonl');
    const writer = new LedgerWriter(file);
    writer.append({
      v: 1,
      ts: '2026-12-28T00:00:00.000Z',
      type: 'session',
      event: 'start',
      server: 'local',
    });
    writer.append({
      v: 1,
      ts: '2026-12-28T00:00:01.000Z',
      type: 'tools_list',
      server: 'local',
      tools: [
        {
          name: 'echo',
          descriptionBytes: 4,
          schemaBytes: 8,
          definitionBytes: 16,
          estimatedTokens: 4,
        },
      ],
    });
    const text = readFileSync(file, 'utf8');
    assert.equal(text.trim().split('\n').length, 2);
    writeFileSync(file, `${text}this is not json\n{"v":2,"type":"nope"}\n`, 'utf8');
    const read = readLedger(file);
    assert.equal(read.records.length, 2);
    assert.equal(read.skipped, 2);
    assert.equal(readLedger(join(dir, 'missing.jsonl')).records.length, 0);
  });

  it('never persists a raw secret when recording a leak', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-secret-'));
    const file = join(dir, 'ledger.jsonl');
    const scanned = scanValue({ content: [{ type: 'text', text: `token ${SECRET}` }] }, true);
    assert.equal(JSON.stringify(scanned.value).includes(SECRET), false);
    const record: ToolCallRecord = {
      v: 1,
      ts: '2026-12-28T00:00:02.000Z',
      type: 'tool_call',
      server: 'local',
      tool: 'read_file',
      effect: 'allow',
      outcome: 'forwarded',
      via: 'default',
      argsBytes: 12,
      argumentKeys: ['path'],
      resultBytes: 40,
      isError: false,
      suspectedLeaks: scanned.findings.map((finding) => ({
        type: finding.type,
        location: 'result',
        count: finding.count,
      })),
      redacted: true,
    };
    new LedgerWriter(file).append(record);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes('aws_access_key_id'), true);
    assert.equal(text.includes('[REDACTED:'), false);
    const parsed = JSON.parse(text) as ToolCallRecord;
    assert.equal(parsed.suspectedLeaks[0]?.type, 'aws_access_key_id');
    assert.equal('result' in parsed, false);
    assert.equal('arguments' in parsed, false);
  });
});
