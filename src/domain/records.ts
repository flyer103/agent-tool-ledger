import type { Effect } from './policy.js';
import type { SecretType } from './secrets.js';

export type DecisionVia = 'rule' | 'default' | 'approval' | 'session-approval' | 'tty';
export type CallOutcome = 'forwarded' | 'blocked';
export type ConfirmResolution = 'disabled' | 'unavailable' | 'timeout' | 'declined' | 'approved';
export type LeakLocation = 'arguments' | 'result';

export interface LeakRecord {
  type: SecretType;
  location: LeakLocation;
  count: number;
}

export interface SessionRecord {
  v: 1;
  ts: string;
  type: 'session';
  event: 'start' | 'stop';
  server: string;
  command?: string;
  redactSecrets?: boolean;
  policyPath?: string;
  exitCode?: number;
}

export interface ToolMeasurement {
  name: string;
  descriptionBytes: number;
  schemaBytes: number;
  definitionBytes: number;
  estimatedTokens: number;
}

export interface ToolsListRecord {
  v: 1;
  ts: string;
  type: 'tools_list';
  server: string;
  tools: ToolMeasurement[];
}

/**
 * Audit record for one tools/call.
 * Raw argument values and raw results are intentionally absent so a ledger
 * file cannot become a second copy of a leaked credential.
 */
export interface ToolCallRecord {
  v: 1;
  ts: string;
  type: 'tool_call';
  server: string;
  tool: string;
  effect: Effect;
  outcome: CallOutcome;
  via: DecisionVia;
  ruleId?: string;
  reason?: string;
  confirmResolution?: ConfirmResolution;
  latencyMs?: number;
  argsBytes: number;
  argumentKeys: string[];
  resultBytes?: number;
  isError?: boolean;
  suspectedLeaks: LeakRecord[];
  redacted: boolean;
}

export type LedgerRecord = SessionRecord | ToolsListRecord | ToolCallRecord;

export function isLedgerRecord(value: unknown): value is LedgerRecord {
  if (!isObject(value)) return false;
  if (value.v !== 1) return false;
  if (typeof value.ts !== 'string' || typeof value.server !== 'string') return false;
  if (value.type === 'session') {
    return value.event === 'start' || value.event === 'stop';
  }
  if (value.type === 'tools_list') {
    return Array.isArray(value.tools);
  }
  if (value.type === 'tool_call') {
    return (
      typeof value.tool === 'string' &&
      (value.effect === 'allow' || value.effect === 'deny' || value.effect === 'confirm') &&
      (value.outcome === 'forwarded' || value.outcome === 'blocked') &&
      Array.isArray(value.suspectedLeaks) &&
      Array.isArray(value.argumentKeys)
    );
  }
  return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
