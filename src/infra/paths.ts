import os from 'node:os';
import path from 'node:path';

export function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function defaultLedgerPath(): string {
  return path.join(os.homedir(), '.agent-tool-ledger', 'ledger.jsonl');
}

export function resolveUserPath(input: string): string {
  return path.resolve(expandHome(input));
}
