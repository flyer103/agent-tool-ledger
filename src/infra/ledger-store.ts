import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLedgerRecord, type LedgerRecord } from '../domain/records.js';

export class LedgerWriter {
  constructor(private readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    closeSync(openSync(filePath, 'a'));
  }

  append(record: LedgerRecord): void {
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
  }
}

export interface LedgerRead {
  records: LedgerRecord[];
  skipped: number;
}

export function readLedger(filePath: string): LedgerRead {
  if (!existsSync(filePath)) return { records: [], skipped: 0 };
  const text = readFileSync(filePath, 'utf8');
  const records: LedgerRecord[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (isLedgerRecord(value)) records.push(value);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}
