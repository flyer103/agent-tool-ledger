import { analyzeTools } from "./catalog.js";
import { isJsonRpcId, isJsonRpcResponse, isRecord, idKey, parseFrame } from "./jsonrpc.js";
import { outwardRecordFields } from "./outward.js";
import { blockedMessage, evaluatePolicy, type CompiledPolicy } from "./policy.js";
import { inspectValue, matchedArgPreview, redactValue, shouldRecordArgPreview } from "./secrets.js";
import type { Decision, LedgerWriter, SecretFinding, ToolCallRecord } from "./types.js";

export interface ProxySessionOptions {
  sessionId: string;
  server: string;
  policy: CompiledPolicy;
  redactSecrets: boolean;
  ledger: LedgerWriter;
  log?: (message: string) => void;
  now?: () => number;
}

interface PendingList {
  method: "tools/list";
  startedAt: number;
  fresh: boolean;
}

interface PendingCall {
  method: "tools/call";
  startedAt: number;
  tool: string;
  decision: Decision;
  matchedRule?: string;
  argBytes: number;
  argFindings: SecretFinding[];
  arguments: unknown;
}

type Pending = PendingList | PendingCall;

export interface LineEffect {
  toChild?: string;
  toClient?: string;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

function toolNameOf(params: unknown): string {
  if (isRecord(params) && typeof params.name === "string" && params.name.length > 0) {
    return params.name;
  }
  return "(unknown)";
}

function argumentsOf(params: unknown): unknown {
  if (isRecord(params) && "arguments" in params) return params.arguments;
  return {};
}

function resultIsError(msg: Record<string, unknown>): boolean {
  if ("error" in msg) return true;
  if (isRecord(msg.result) && msg.result.isError === true) return true;
  return false;
}

function payloadForScan(msg: Record<string, unknown>): unknown {
  if ("result" in msg) return msg.result;
  if ("error" in msg) return msg.error;
  return msg;
}

export class ProxySession {
  private readonly pending = new Map<string, Pending>();
  private catalogBuffer: unknown[] = [];
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly opts: ProxySessionOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => undefined);
  }

  pendingCount(): number {
    return this.pending.size;
  }

  async onClientLine(line: string): Promise<LineEffect> {
    const trimmed = line.trim();
    if (trimmed.length === 0) return {};

    const parsed = parseFrame(trimmed);
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      return { toChild: trimmed };
    }

    if (!isJsonRpcId(parsed.id)) {
      return { toChild: trimmed };
    }

    if (parsed.method === "tools/call") {
      return this.onToolCallRequest(parsed, trimmed);
    }

    if (parsed.method === "tools/list") {
      const params = parsed.params;
      const fresh = !(isRecord(params) && typeof params.cursor === "string" && params.cursor.length > 0);
      this.pending.set(idKey(parsed.id), {
        method: "tools/list",
        startedAt: this.now(),
        fresh,
      });
      return { toChild: trimmed };
    }

    return { toChild: trimmed };
  }

  private async onToolCallRequest(msg: Record<string, unknown>, frame: string): Promise<LineEffect> {
    const id = msg.id;
    if (!isJsonRpcId(id)) return { toChild: frame };

    const tool = toolNameOf(msg.params);
    const args = argumentsOf(msg.params);
    const decision = evaluatePolicy(this.opts.policy, {
      server: this.opts.server,
      tool,
      arguments: args,
    });
    const argFindings = inspectValue(args).map(
      (finding): SecretFinding => ({
        ruleId: finding.ruleId,
        direction: "arg",
        preview: finding.preview,
      }),
    );
    const startedAt = this.now();
    const argBytes = byteLength(args);

    if (decision.action === "deny" || decision.action === "ask") {
      const text =
        decision.action === "ask"
          ? `${blockedMessage({ ...decision, action: "deny" })} (ask degraded to deny: wrap has no approver)`
          : blockedMessage(decision);
      const result = {
        content: [{ type: "text", text }],
        isError: true,
      };
      const response = {
        jsonrpc: "2.0",
        id,
        result,
      };
      const record = this.toolCallRecord({
        tool,
        decision: "deny",
        matchedRule: decision.matchedRule,
        startedAt,
        argBytes,
        resultBytes: byteLength(result),
        isError: true,
        secretFindings: argFindings,
        arguments: args,
      });
      await this.writeCall(record);
      this.log(`deny ${tool} rule=${decision.matchedRule ?? "default"} ${decision.reason ?? ""}`.trim());
      for (const finding of argFindings) {
        this.log(`secret ${finding.ruleId} arg tool=${tool} preview=${finding.preview}`);
      }
      return { toClient: JSON.stringify(response) };
    }

    const pending: PendingCall = {
      method: "tools/call",
      startedAt,
      tool,
      decision: decision.action,
      argBytes,
      argFindings,
      arguments: args,
    };
    if (decision.matchedRule !== undefined) pending.matchedRule = decision.matchedRule;
    this.pending.set(idKey(id), pending);

    if (decision.action === "warn") {
      this.log(`warn ${tool} rule=${decision.matchedRule ?? "default"} ${decision.reason ?? ""}`.trim());
    }
    return { toChild: frame };
  }

  async onServerLine(line: string): Promise<LineEffect> {
    const trimmed = line.trim();
    if (trimmed.length === 0) return {};

    const parsed = parseFrame(trimmed);
    if (!isRecord(parsed) || !isJsonRpcResponse(parsed) || !isJsonRpcId(parsed.id)) {
      return { toClient: trimmed };
    }

    const key = idKey(parsed.id);
    const pending = this.pending.get(key);
    if (!pending) {
      return { toClient: trimmed };
    }
    this.pending.delete(key);

    if (pending.method === "tools/list") {
      await this.onToolsListResponse(parsed, pending);
      return { toClient: trimmed };
    }

    return this.onToolCallResponse(parsed, pending, trimmed);
  }

  private async onToolsListResponse(msg: Record<string, unknown>, pending: PendingList): Promise<void> {
    if (pending.fresh) this.catalogBuffer = [];
    const result = msg.result;
    if (!isRecord(result)) return;
    const tools = Array.isArray(result.tools) ? result.tools : [];
    this.catalogBuffer.push(...tools);
    const nextCursor = result.nextCursor;
    if (typeof nextCursor === "string" && nextCursor.length > 0) return;

    const analysis = analyzeTools(this.catalogBuffer);
    this.catalogBuffer = [];
    await this.opts.ledger.append({
      v: 1,
      type: "tools_catalog",
      ts: new Date(this.now()).toISOString(),
      sessionId: this.opts.sessionId,
      server: this.opts.server,
      tools: analysis.tools,
      duplicates: analysis.duplicates,
      totalEstTokens: analysis.totalEstTokens,
      totalBytes: analysis.totalBytes,
      source: "wrap",
    });
    this.log(`catalog ${this.opts.server} tools=${analysis.tools.length} tokens=${analysis.totalEstTokens}`);
  }

  private async onToolCallResponse(
    msg: Record<string, unknown>,
    pending: PendingCall,
    original: string,
  ): Promise<LineEffect> {
    const scanned = payloadForScan(msg);
    const resultFindings = inspectValue(scanned).map(
      (finding): SecretFinding => ({
        ruleId: finding.ruleId,
        direction: "result",
        preview: finding.preview,
      }),
    );

    let outbound = original;
    let forwardedPayload: unknown = scanned;
    if (this.opts.redactSecrets && resultFindings.length > 0) {
      const redacted = redactValue(scanned);
      if (redacted.changed) {
        if ("result" in msg) msg.result = redacted.value;
        else if ("error" in msg) msg.error = redacted.value;
        outbound = JSON.stringify(msg);
        forwardedPayload = redacted.value;
        for (const finding of resultFindings) finding.redacted = true;
      }
    }

    const secretFindings = [...pending.argFindings, ...resultFindings];
    const record = this.toolCallRecord({
      tool: pending.tool,
      decision: pending.decision,
      matchedRule: pending.matchedRule,
      startedAt: pending.startedAt,
      argBytes: pending.argBytes,
      resultBytes: byteLength(forwardedPayload),
      isError: resultIsError(msg),
      secretFindings,
      arguments: pending.arguments,
    });
    await this.writeCall(record);
    this.log(`tool ${pending.tool} ${pending.decision} ${record.durationMs}ms`);
    for (const finding of secretFindings) {
      const flag = finding.redacted ? " redacted" : "";
      this.log(`secret ${finding.ruleId} ${finding.direction} tool=${pending.tool} preview=${finding.preview}${flag}`);
    }
    return { toClient: outbound };
  }

  private toolCallRecord(input: {
    tool: string;
    decision: Decision;
    matchedRule?: string;
    startedAt: number;
    argBytes: number;
    resultBytes: number;
    isError: boolean;
    secretFindings: SecretFinding[];
    arguments: unknown;
  }): ToolCallRecord {
    const ended = this.now();
    const record: ToolCallRecord = {
      v: 1,
      type: "tool_call",
      ts: new Date(ended).toISOString(),
      sessionId: this.opts.sessionId,
      server: this.opts.server,
      tool: input.tool,
      decision: input.decision,
      durationMs: Math.max(0, ended - input.startedAt),
      argBytes: input.argBytes,
      resultBytes: input.resultBytes,
      isError: input.isError,
      secretFindings: input.secretFindings,
      source: "wrap",
    };
    if (input.matchedRule !== undefined) record.matchedRule = input.matchedRule;
    if (shouldRecordArgPreview(this.opts.policy.recordMatchedArgs, input.decision, input.secretFindings)) {
      record.argPreview = matchedArgPreview(input.arguments);
    }
    const outward = outwardRecordFields(input.tool, input.arguments);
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
    return record;
  }

  private async writeCall(record: ToolCallRecord): Promise<void> {
    try {
      await this.opts.ledger.append(record);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`audit record dropped: ${message}`);
    }
  }
}
