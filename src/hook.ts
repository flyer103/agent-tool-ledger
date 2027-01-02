import { classifyOutward, outwardRecordFields, type OutwardMatch } from "./outward.js";
import { blockedMessage, evaluatePolicy, type CompiledPolicy, type PolicyDecision } from "./policy.js";
import { inspectValue, matchedArgPreview, redactValue, shouldRecordArgPreview } from "./secrets.js";
import type { Decision, LedgerWriter, PolicyErrorRecord, SecretFinding, ToolCallRecord } from "./types.js";

export type HookDialect = "claude-code" | "codex";

export interface HookRunOptions {
  dialect?: HookDialect;
  host?: string;
  policy: CompiledPolicy;
  policyError?: string;
  ledger: LedgerWriter;
  redactSecrets: boolean;
  log?: (message: string) => void;
  now?: () => number;
  /** Test seam. Production hook uses `classifyOutward`. */
  classifyOutward?: (tool: string, args: unknown) => OutwardMatch | undefined;
}

export interface HookRunResult {
  exitCode: number;
  stdout: string;
}

interface ParsedEvent {
  dialect: HookDialect;
  event: string;
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  toolResponse: unknown;
  durationMs: number;
  isError: boolean;
  toolUseId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Codex payloads carry `turn_id` and/or a null `transcript_path`. */
export function detectDialect(payload: Record<string, unknown>, forced?: HookDialect): HookDialect {
  if (forced !== undefined) return forced;
  if (typeof payload.turn_id === "string") return "codex";
  if (payload.transcript_path === null) return "codex";
  return "claude-code";
}

export function splitToolName(toolName: string, host: string): { server: string; tool: string } {
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    return { server: match[1], tool: match[2] };
  }
  return { server: host, tool: toolName.length > 0 ? toolName : "(unknown)" };
}

function sourceOf(dialect: HookDialect): string {
  return `hook:${dialect}`;
}

function findingsOf(value: unknown, direction: SecretFinding["direction"]): SecretFinding[] {
  return inspectValue(value).map((finding) => ({
    ruleId: finding.ruleId,
    direction,
    preview: finding.preview,
  }));
}

function parseEvent(payload: Record<string, unknown>, dialect: HookDialect): ParsedEvent {
  const event = stringField(payload, "hook_event_name") ?? "";
  const sessionId = stringField(payload, "session_id") ?? "hook";
  const toolName = stringField(payload, "tool_name") ?? "(unknown)";
  const durationRaw = payload.duration_ms;
  const durationMs = typeof durationRaw === "number" && Number.isFinite(durationRaw) ? Math.max(0, durationRaw) : 0;
  const response = "tool_response" in payload ? payload.tool_response : payload.tool_output;
  const isError =
    payload.is_error === true ||
    (isRecord(response) && (response.isError === true || response.is_error === true));
  const parsed: ParsedEvent = {
    dialect,
    event,
    sessionId,
    toolName,
    toolInput: "tool_input" in payload ? payload.tool_input : {},
    toolResponse: response,
    durationMs,
    isError,
  };
  const toolUseId = stringField(payload, "tool_use_id");
  if (toolUseId !== undefined) parsed.toolUseId = toolUseId;
  return parsed;
}

function preToolDecision(
  policy: CompiledPolicy,
  names: { server: string; tool: string },
  toolInput: unknown,
  argFindings: SecretFinding[],
  classify: (tool: string, args: unknown) => OutwardMatch | undefined,
): PolicyDecision {
  let decision = evaluatePolicy(
    policy,
    {
      server: names.server,
      tool: names.tool,
      arguments: toolInput,
    },
    classify,
  );
  if (argFindings.length > 0 && policy.secretAction !== "allow") {
    decision = moreRestrictive(decision, {
      action: policy.secretAction,
      matchedRule: "secret",
      reason: secretBlockReason(argFindings, "input"),
    });
  }
  return decision;
}

export function preDenyStdout(dialect: HookDialect, reason: string): string {
  if (dialect === "codex") {
    return `${JSON.stringify({
      decision: "block",
      reason,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    })}\n`;
  }
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  })}\n`;
}

function preAskStdout(reason: string): string {
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: reason,
    },
  })}\n`;
}

export function postBlockStdout(reason: string, extra?: Record<string, unknown>): string {
  return `${JSON.stringify({
    decision: "block",
    reason,
    ...(extra ?? {}),
  })}\n`;
}

function askReason(base: string): string {
  return `${base} (ask degraded to deny: Codex hooks have no ask path)`;
}

function secretBlockReason(findings: SecretFinding[], direction: "input" | "output"): string {
  const ids = [...new Set(findings.map((finding) => finding.ruleId))].join(", ");
  return `secret detected in tool ${direction} (${ids})`;
}

function moreRestrictive(current: PolicyDecision, next: PolicyDecision): PolicyDecision {
  const rank = (action: Decision): number => {
    if (action === "deny") return 3;
    if (action === "ask") return 2;
    if (action === "warn") return 1;
    return 0;
  };
  return rank(next.action) > rank(current.action) ? next : current;
}

async function writeRecord(ledger: LedgerWriter, record: Parameters<LedgerWriter["append"]>[0], log: (message: string) => void): Promise<boolean> {
  try {
    await ledger.append(record);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`audit record dropped: ${message}`);
    return false;
  }
}

function toolCallRecord(input: {
  now: number;
  sessionId: string;
  server: string;
  tool: string;
  decision: Decision;
  matchedRule?: string;
  durationMs: number;
  argBytes: number;
  resultBytes: number;
  isError: boolean;
  secretFindings: SecretFinding[];
  source: string;
  host: string;
  toolUseId?: string;
  argPreview?: string;
  toolInput?: unknown;
  classify?: (tool: string, args: unknown) => OutwardMatch | undefined;
  skipOutward?: boolean;
}): ToolCallRecord {
  const record: ToolCallRecord = {
    v: 1,
    type: "tool_call",
    ts: new Date(input.now).toISOString(),
    sessionId: input.sessionId,
    server: input.server,
    tool: input.tool,
    decision: input.decision === "ask" ? "ask" : input.decision,
    durationMs: input.durationMs,
    argBytes: input.argBytes,
    resultBytes: input.resultBytes,
    isError: input.isError,
    secretFindings: input.secretFindings,
    source: input.source,
    host: input.host,
  };
  if (input.matchedRule !== undefined) record.matchedRule = input.matchedRule;
  if (input.toolUseId !== undefined) record.toolUseId = input.toolUseId;
  if (input.argPreview !== undefined) record.argPreview = input.argPreview;
  if (input.toolInput !== undefined && input.skipOutward !== true) {
    const outward = outwardRecordFields(input.tool, input.toolInput, input.classify ?? classifyOutward);
    if (outward !== undefined) {
      record.outwardKind = outward.outwardKind;
      if (outward.outwardForce === true) record.outwardForce = true;
      if (outward.outwardDefaultBranch !== undefined) record.outwardDefaultBranch = outward.outwardDefaultBranch;
      if (outward.outwardDefaultBranchName !== undefined) {
        record.outwardDefaultBranchName = outward.outwardDefaultBranchName;
      }
      if (record.argPreview === undefined && outward.argPreview !== undefined) {
        record.argPreview = outward.argPreview;
      }
    }
  }
  return record;
}

function previewForCall(
  policy: CompiledPolicy,
  decision: Decision,
  findings: SecretFinding[],
  toolInput: unknown,
): string | undefined {
  if (!shouldRecordArgPreview(policy.recordMatchedArgs, decision, findings)) return undefined;
  return matchedArgPreview(toolInput);
}

/**
 * When policy loading fails and failClosed is false, allow the call so the host
 * is not bricked. Set to false to deny instead.
 */
const ALLOW_ON_INVALID_POLICY_WHEN_FAIL_OPEN = true;

function denyOnInvalidPolicy(failClosed: boolean): boolean {
  if (failClosed) return true;
  return !ALLOW_ON_INVALID_POLICY_WHEN_FAIL_OPEN;
}

function classifierOutcome(
  decided: PolicyDecision | undefined,
  dialect: HookDialect,
  failClosed: boolean,
): "deny" | "ask" | "warn" | "allow" {
  if (decided?.action === "deny" || (decided?.action === "ask" && dialect === "codex")) return "deny";
  if (decided?.action === "ask") return "ask";
  if (decided?.action === "warn") return "warn";
  return failClosed ? "deny" : "allow";
}

function classifierFailureMessage(
  detail: string,
  outcome: "deny" | "ask" | "warn" | "allow",
  decided: PolicyDecision | undefined,
): string {
  if (outcome === "deny") {
    if (decided?.action === "deny" || decided?.action === "ask") {
      return `outward classifier failed: ${detail}; calls were denied`;
    }
    return `outward classifier failed: ${detail}; calls were denied (failClosed)`;
  }
  if (outcome === "ask") return `outward classifier failed: ${detail}; calls were asked`;
  if (outcome === "warn") return `outward classifier failed: ${detail}; calls were warned`;
  return `outward classifier failed: ${detail}; calls were allowed (failClosed: false)`;
}

async function classifierFailure(
  err: unknown,
  opts: HookRunOptions,
  input: {
    dialect: HookDialect;
    event: string;
    sessionId: string;
    server: string;
    tool: string;
    toolInput: unknown;
    toolUseId?: string;
    source: string;
    host: string;
    now: number;
    log: (message: string) => void;
    decided?: PolicyDecision;
  },
): Promise<HookRunResult> {
  const detail = err instanceof Error ? err.message : String(err);
  const outcome = classifierOutcome(input.decided, input.dialect, opts.policy.failClosed);
  const message = classifierFailureMessage(detail, outcome, input.decided);
  input.log(message);
  await writeRecord(
    opts.ledger,
    policyErrorRecord({
      now: input.now,
      sessionId: input.sessionId,
      server: input.server,
      message,
      source: input.source,
      host: input.host,
    }),
    input.log,
  );
  if (outcome === "deny" || outcome === "ask") {
    const record = toolCallRecord({
      now: input.now,
      sessionId: input.sessionId,
      server: input.server,
      tool: input.tool,
      decision: outcome,
      matchedRule: input.decided?.matchedRule,
      durationMs: 0,
      argBytes: byteLength(input.toolInput),
      resultBytes: 0,
      isError: outcome === "deny",
      secretFindings: [],
      source: input.source,
      host: input.host,
      toolUseId: input.toolUseId,
      skipOutward: true,
    });
    await writeRecord(opts.ledger, record, input.log);
  }
  if (outcome === "allow" || outcome === "warn") {
    return { exitCode: 0, stdout: "" };
  }
  const reason =
    input.decided !== undefined
      ? outcome === "ask"
        ? (input.decided.reason ?? blockedMessage(input.decided))
        : input.decided.action === "ask"
          ? askReason(input.decided.reason ?? blockedMessage(input.decided))
          : blockedMessage(input.decided)
      : message;
  if (input.event === "PreToolUse") {
    return { exitCode: 0, stdout: outcome === "ask" ? preAskStdout(reason) : preDenyStdout(input.dialect, reason) };
  }
  if (input.event === "PostToolUse") {
    return { exitCode: 0, stdout: outcome === "deny" ? postBlockStdout(reason) : "" };
  }
  return { exitCode: 2, stdout: "" };
}

function policyErrorRecord(input: {
  now: number;
  sessionId: string;
  server: string;
  message: string;
  source: string;
  host: string;
}): PolicyErrorRecord {
  return {
    v: 1,
    type: "policy_error",
    ts: new Date(input.now).toISOString(),
    sessionId: input.sessionId,
    server: input.server,
    message: input.message,
    source: input.source,
    host: input.host,
  };
}

export async function handleHookEvent(raw: string, opts: HookRunOptions): Promise<HookRunResult> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  const failClosed = opts.policy.failClosed;

  const fail = (message: string, dialect: HookDialect, event: string): HookRunResult => {
    log(message);
    if (!failClosed) return { exitCode: 0, stdout: "" };
    if (event === "PreToolUse") {
      return { exitCode: 0, stdout: preDenyStdout(dialect, `agent-tool-ledger fail-closed: ${message}`) };
    }
    if (event === "PostToolUse") {
      return { exitCode: 0, stdout: postBlockStdout(`agent-tool-ledger fail-closed: ${message}`) };
    }
    return { exitCode: 2, stdout: "" };
  };

  if (opts.policyError !== undefined) {
    let dialect: HookDialect = opts.dialect ?? "claude-code";
    let event = "";
    let sessionId = "hook";
    let toolName = "(unknown)";
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) {
        dialect = detectDialect(parsed, opts.dialect);
        event = stringField(parsed, "hook_event_name") ?? "";
        sessionId = stringField(parsed, "session_id") ?? "hook";
        toolName = stringField(parsed, "tool_name") ?? "(unknown)";
      }
    } catch {
      // Keep the fail-open / fail-closed decision below.
    }
    const host = opts.host ?? dialect;
    const names = splitToolName(toolName, host);
    const source = sourceOf(dialect);
    const message = opts.policyError;
    log(message);
    await writeRecord(
      opts.ledger,
      policyErrorRecord({
        now: now(),
        sessionId,
        server: names.server,
        message,
        source,
        host,
      }),
      log,
    );
    if (!denyOnInvalidPolicy(failClosed)) {
      return { exitCode: 0, stdout: "" };
    }
    if (event === "PreToolUse") {
      return { exitCode: 0, stdout: preDenyStdout(dialect, message) };
    }
    if (event === "PostToolUse") {
      return { exitCode: 0, stdout: postBlockStdout(message) };
    }
    return { exitCode: 2, stdout: "" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw) as unknown;
  } catch {
    return fail("malformed hook stdin: not valid JSON", opts.dialect ?? "claude-code", "");
  }
  if (!isRecord(payload)) {
    return fail("malformed hook stdin: expected a JSON object", opts.dialect ?? "claude-code", "");
  }

  const dialect = detectDialect(payload, opts.dialect);
  const host = opts.host ?? dialect;
  const event = parseEvent(payload, dialect);
  const source = sourceOf(dialect);

  if (event.event === "SessionStart") {
    await writeRecord(
      opts.ledger,
      {
        v: 1,
        type: "session_start",
        ts: new Date(now()).toISOString(),
        sessionId: event.sessionId,
        server: host,
        command: "hook",
        redactSecrets: opts.redactSecrets,
        source,
        host,
      },
      log,
    );
    return { exitCode: 0, stdout: "" };
  }

  if (event.event === "Stop" || event.event === "SessionEnd") {
    await writeRecord(
      opts.ledger,
      {
        v: 1,
        type: "session_end",
        ts: new Date(now()).toISOString(),
        sessionId: event.sessionId,
        server: host,
        exitCode: 0,
        source,
        host,
      },
      log,
    );
    return { exitCode: 0, stdout: "" };
  }

  if (event.event !== "PreToolUse" && event.event !== "PostToolUse") {
    return { exitCode: 0, stdout: "" };
  }

  const names = splitToolName(event.toolName, host);
  const argFindings = findingsOf(event.toolInput, "arg");
  const classify = opts.classifyOutward ?? classifyOutward;
  let decided: PolicyDecision | undefined;

  try {
    decided = preToolDecision(opts.policy, names, event.toolInput, argFindings, classify);

    if (event.event === "PreToolUse") {
      if (decided.action === "deny" || (decided.action === "ask" && dialect === "codex")) {
        const reason =
          decided.action === "ask"
            ? askReason(decided.reason ?? blockedMessage(decided))
            : blockedMessage(decided);
        const denyRecord = toolCallRecord({
          now: now(),
          sessionId: event.sessionId,
          server: names.server,
          tool: names.tool,
          decision: "deny",
          matchedRule: decided.matchedRule,
          durationMs: 0,
          argBytes: byteLength(event.toolInput),
          resultBytes: 0,
          isError: true,
          secretFindings: argFindings,
          source,
          host,
          toolUseId: event.toolUseId,
          argPreview: previewForCall(opts.policy, "deny", argFindings, event.toolInput),
          toolInput: event.toolInput,
          classify,
        });
        const wrote = await writeRecord(opts.ledger, denyRecord, log);
        if (!wrote && failClosed) {
          return fail("ledger write failed", dialect, "PreToolUse");
        }
        log(`deny ${names.tool} dialect=${dialect} ${reason}`);
        return { exitCode: 0, stdout: preDenyStdout(dialect, reason) };
      }

      if (decided.action === "ask") {
        const reason = decided.reason ?? blockedMessage(decided);
        const askRecord = toolCallRecord({
          now: now(),
          sessionId: event.sessionId,
          server: names.server,
          tool: names.tool,
          decision: "ask",
          matchedRule: decided.matchedRule,
          durationMs: 0,
          argBytes: byteLength(event.toolInput),
          resultBytes: 0,
          isError: false,
          secretFindings: argFindings,
          source,
          host,
          toolUseId: event.toolUseId,
          argPreview: previewForCall(opts.policy, "ask", argFindings, event.toolInput),
          toolInput: event.toolInput,
          classify,
        });
        const wrote = await writeRecord(opts.ledger, askRecord, log);
        if (!wrote && failClosed) {
          return fail("ledger write failed", dialect, "PreToolUse");
        }
        log(`ask ${names.tool} dialect=${dialect} ${reason}`);
        return { exitCode: 0, stdout: preAskStdout(reason) };
      }

      if (decided.action === "warn") {
        const warnRecord = toolCallRecord({
          now: now(),
          sessionId: event.sessionId,
          server: names.server,
          tool: names.tool,
          decision: "warn",
          matchedRule: decided.matchedRule,
          durationMs: 0,
          argBytes: byteLength(event.toolInput),
          resultBytes: 0,
          isError: false,
          secretFindings: argFindings,
          source,
          host,
          toolUseId: event.toolUseId,
          argPreview: previewForCall(opts.policy, "warn", argFindings, event.toolInput),
          toolInput: event.toolInput,
          classify,
        });
        const wrote = await writeRecord(opts.ledger, warnRecord, log);
        if (!wrote && failClosed) {
          return fail("ledger write failed", dialect, "PreToolUse");
        }
        log(`warn ${names.tool} rule=${decided.matchedRule ?? "default"} ${decided.reason ?? ""}`.trim());
      }
      for (const finding of argFindings) {
        log(`secret ${finding.ruleId} arg tool=${names.tool} preview=${finding.preview}`);
      }
      return { exitCode: 0, stdout: "" };
    }

    const resultFindings = findingsOf(event.toolResponse, "result");
    const secretFindings = [...argFindings, ...resultFindings];
    let outboundResponse = event.toolResponse;
    let redacted = false;
    if (opts.redactSecrets && resultFindings.length > 0) {
      const rewritten = redactValue(event.toolResponse);
      if (rewritten.changed) {
        outboundResponse = rewritten.value;
        redacted = true;
        for (const finding of resultFindings) finding.redacted = true;
      }
    }

    const recordedDecision =
      decided.action === "deny" || decided.action === "ask" ? "allow" : decided.action;
    // Without tool_use_id, report cannot collapse the PreToolUse warn line with
    // this completion, so skip the second write and keep the call counted once.
    const skipDuplicateWarn = recordedDecision === "warn" && event.toolUseId === undefined;
    let postRecord: ToolCallRecord | undefined;
    if (!skipDuplicateWarn) {
      postRecord = toolCallRecord({
        now: now(),
        sessionId: event.sessionId,
        server: names.server,
        tool: names.tool,
        decision: recordedDecision,
        matchedRule: decided.matchedRule,
        durationMs: event.durationMs,
        argBytes: byteLength(event.toolInput),
        resultBytes: byteLength(outboundResponse),
        isError: event.isError,
        secretFindings,
        source,
        host,
        toolUseId: event.toolUseId,
        argPreview: previewForCall(opts.policy, recordedDecision, secretFindings, event.toolInput),
        toolInput: event.toolInput,
        classify,
      });
    }
    const wrote = skipDuplicateWarn || postRecord === undefined ? true : await writeRecord(opts.ledger, postRecord, log);
    if (!wrote && failClosed) {
      return fail("ledger write failed", dialect, "PostToolUse");
    }

    for (const finding of secretFindings) {
      const flag = finding.redacted ? " redacted" : "";
      log(`secret ${finding.ruleId} ${finding.direction} tool=${names.tool} preview=${finding.preview}${flag}`);
    }

    const extra: Record<string, unknown> = {};
    if (redacted) {
      extra.hookSpecificOutput = {
        hookEventName: "PostToolUse",
        updatedToolOutput: outboundResponse,
      };
    }

    if (resultFindings.length > 0 && (opts.policy.secretAction === "deny" || opts.policy.secretAction === "ask")) {
      const reason =
        opts.policy.secretAction === "ask" && dialect === "codex"
          ? askReason(secretBlockReason(resultFindings, "output"))
          : secretBlockReason(resultFindings, "output");
      return { exitCode: 0, stdout: postBlockStdout(reason, Object.keys(extra).length > 0 ? extra : undefined) };
    }

    if (redacted) {
      return { exitCode: 0, stdout: `${JSON.stringify(extra)}\n` };
    }
    return { exitCode: 0, stdout: "" };
  } catch (err) {
    return classifierFailure(err, opts, {
      dialect,
      event: event.event,
      sessionId: event.sessionId,
      server: names.server,
      tool: names.tool,
      toolInput: event.toolInput,
      toolUseId: event.toolUseId,
      source,
      host,
      now: now(),
      log,
      decided,
    });
  }
}
