import type { Decision, LedgerRecord, SecretFinding, ToolCallRecord } from "./types.js";

export function isToolCall(record: LedgerRecord): record is ToolCallRecord {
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

export function isNestedCall(call: ToolCallRecord): boolean {
  return call.toolUseId !== undefined && call.toolUseId.includes(NESTED_MARK);
}

/** Root id is the `toolUseId` prefix before `:ptc:`. Records without an id stay unique. */
export function rootCallId(call: ToolCallRecord, fallback: string): string {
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
  const approvedAsk = earlier.decision === "ask" && later.decision === "allow";
  const merged: ToolCallRecord = {
    ...later,
    decision: approvedAsk ? "allow" : moreRestrictive(earlier.decision, later.decision),
    secretFindings: mergeFindings(earlier.secretFindings, later.secretFindings),
    isError: later.isError || earlier.decision === "deny" || earlier.isError,
  };
  if (approvedAsk) merged.askApproved = true;
  if (later.matchedRule === undefined && earlier.matchedRule !== undefined) {
    merged.matchedRule = earlier.matchedRule;
  }
  if (later.argPreview === undefined && earlier.argPreview !== undefined) {
    merged.argPreview = earlier.argPreview;
  }
  if (later.outwardKind === undefined && earlier.outwardKind !== undefined) {
    merged.outwardKind = earlier.outwardKind;
  }
  if (later.outwardForce !== true && earlier.outwardForce === true) {
    merged.outwardForce = true;
  }
  if (later.outwardDefaultBranch === undefined && earlier.outwardDefaultBranch !== undefined) {
    merged.outwardDefaultBranch = earlier.outwardDefaultBranch;
  }
  if (later.outwardDefaultBranchName === undefined && earlier.outwardDefaultBranchName !== undefined) {
    merged.outwardDefaultBranchName = earlier.outwardDefaultBranchName;
  }
  if (later.askApproved !== true && earlier.askApproved === true) {
    merged.askApproved = true;
  }
  return merged;
}

export function collapseCallsByToolUseId(calls: ToolCallRecord[]): ToolCallRecord[] {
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

export function parentKey(call: ToolCallRecord): string | undefined {
  if (!isNestedCall(call) || call.toolUseId === undefined) return undefined;
  const rootId = rootCallId(call, "");
  if (rootId.length === 0) return undefined;
  return `${call.sessionId}\0${rootId}`;
}

export function callKey(call: ToolCallRecord): string | undefined {
  if (call.toolUseId === undefined || call.toolUseId.length === 0) return undefined;
  return `${call.sessionId}\0${call.toolUseId}`;
}

/**
 * Nested `:ptc:` calls stay nested when the parent is present. A nested
 * record whose parent is missing is counted as a top-level call.
 */
export function splitCountedCalls(calls: ToolCallRecord[]): {
  countedCalls: ToolCallRecord[];
  nestedCalls: ToolCallRecord[];
} {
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
    countedCalls.push(call);
  }
  return { countedCalls, nestedCalls };
}

/** Same secret-row identity `report` uses: session, root call, rule, preview, direction, redaction. */
export function countSecretRows(calls: ToolCallRecord[]): number {
  const seen = new Set<string>();
  for (const [index, call] of calls.entries()) {
    const rootId = rootCallId(call, `anon:${index}`);
    for (const finding of call.secretFindings) {
      const redacted = finding.redacted === true ? "1" : "0";
      seen.add(`${call.sessionId}\0${rootId}\0${finding.ruleId}\0${finding.preview}\0${finding.direction}\0${redacted}`);
    }
  }
  return seen.size;
}
