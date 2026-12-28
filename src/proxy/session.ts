import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { measureTool, readNextCursor, readToolDefinitions } from '../domain/budget.js';
import type { Policy } from '../domain/policy.js';
import { type Approval, evaluatePolicy } from '../domain/policy.js';
import type {
  ConfirmResolution,
  DecisionVia,
  LeakLocation,
  LeakRecord,
  ToolMeasurement,
} from '../domain/records.js';
import { type SecretFinding, safeArgumentKeys, scanValue } from '../domain/secrets.js';
import { encodeFrame, type Frame, FrameDecoder } from '../infra/framing.js';
import { LedgerWriter } from '../infra/ledger-store.js';
import type { TtyOpener } from '../infra/tty-confirm.js';
import {
  formatBlockMessage,
  isJsonRpcMessage,
  isRequestId,
  type JsonRpcMessage,
  pendingKey,
  readToolCall,
  toolErrorResult,
} from '../mcp/messages.js';
import { resolveConfirm } from './confirm.js';

export interface ProxyOptions {
  serverName: string;
  command: string;
  args: string[];
  policy: Policy;
  policyPath?: string;
  ledgerPath: string;
  redactSecrets: boolean;
  scanArguments: boolean;
  confirmTty: boolean;
  sessionApprovals: Approval[];
  confirmTimeoutMs: number;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  ttyOpener?: TtyOpener;
}

interface PendingCall {
  tool: string;
  effect: Policy['defaultEffect'];
  via: DecisionVia;
  ruleId?: string;
  reason?: string;
  confirmResolution?: ConfirmResolution;
  argsBytes: number;
  argumentKeys: string[];
  argFindings: SecretFinding[];
  started: number;
}

export async function runProxy(options: ProxyOptions): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const log = (message: string) => {
    stderr.write(`[agent-tool-ledger] ${message.replace(/[\r\n]/g, ' ')}\n`);
  };

  const ledger = new LedgerWriter(options.ledgerPath);
  ledger.append({
    v: 1,
    ts: new Date().toISOString(),
    type: 'session',
    event: 'start',
    server: options.serverName,
    command: options.command,
    redactSecrets: options.redactSecrets,
    ...(options.policyPath ? { policyPath: options.policyPath } : {}),
  });

  const child = spawn(options.command, options.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
    windowsHide: true,
  });
  if (!child.stdin || !child.stdout || !child.stderr) {
    throw new Error('failed to open stdio pipes for the upstream server');
  }

  log(
    `proxy server=${options.serverName} command=${options.command} ledger=${options.ledgerPath} policy=${options.policyPath ?? 'none'} redact=${options.redactSecrets}`,
  );

  const clientDecoder = new FrameDecoder();
  const serverDecoder = new FrameDecoder();
  const pending = new Map<string, PendingCall>();
  const pendingLists = new Set<string>();
  let partialTools: ToolMeasurement[] = [];
  let stopped = false;

  const ignorePipe = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') return;
    log(`stream error: ${err.message}`);
  };
  stdin.on('error', ignorePipe);
  stdout.on('error', ignorePipe);
  stderr.on('error', ignorePipe);
  child.stdin.on('error', ignorePipe);
  child.stdout.on('error', ignorePipe);
  child.stderr.on('error', ignorePipe);
  child.stderr.pipe(stderr, { end: false });

  const writeToChild = (buf: Buffer) => writeBuffer(child.stdin, buf);
  const writeToClient = (buf: Buffer) => writeBuffer(stdout, buf);

  let clientChain = Promise.resolve();
  let serverChain = Promise.resolve();

  const onClientData = (chunk: Buffer) => {
    let frames: Frame[];
    try {
      frames = clientDecoder.push(chunk);
    } catch (error) {
      log(`client framing error: ${errorMessage(error)}`);
      child.kill('SIGTERM');
      return;
    }
    for (const frame of frames) {
      clientChain = clientChain
        .then(() => handleClientFrame(frame))
        .catch((error) => log(`client frame error: ${errorMessage(error)}`));
    }
  };

  const onServerData = (chunk: Buffer) => {
    let frames: Frame[];
    try {
      frames = serverDecoder.push(chunk);
    } catch (error) {
      log(`server framing error: ${errorMessage(error)}`);
      child.kill('SIGTERM');
      return;
    }
    for (const frame of frames) {
      serverChain = serverChain
        .then(() => handleServerFrame(frame))
        .catch((error) => log(`server frame error: ${errorMessage(error)}`));
    }
  };

  stdin.on('data', onClientData);
  child.stdout.on('data', onServerData);
  stdin.on('end', () => {
    child.stdin.end();
  });
  stdin.resume();

  const onSignal = (signal: NodeJS.Signals) => {
    child.kill(signal);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  function writeToolList(tools: ToolMeasurement[]): void {
    const tokens = tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0);
    ledger.append({
      v: 1,
      ts: new Date().toISOString(),
      type: 'tools_list',
      server: options.serverName,
      tools,
    });
    log(`tools/list server=${options.serverName} tools=${tools.length} schemaTokens=${tokens}`);
  }

  function flushPartialTools(): void {
    if (partialTools.length === 0) return;
    const tools = partialTools;
    partialTools = [];
    writeToolList(tools);
  }

  function stopLedger(exitCode: number): void {
    if (stopped) return;
    stopped = true;
    flushPartialTools();
    ledger.append({
      v: 1,
      ts: new Date().toISOString(),
      type: 'session',
      event: 'stop',
      server: options.serverName,
      exitCode,
    });
  }

  async function handleClientFrame(frame: Frame): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.json);
    } catch (error) {
      log(`dropped unparsable client frame: ${errorMessage(error)}`);
      return;
    }
    if (!isJsonRpcMessage(parsed)) {
      await writeToChild(encodeFrame(frame.mode, frame.json));
      return;
    }

    if (parsed.method === 'tools/list' && isRequestId(parsed.id)) {
      pendingLists.add(pendingKey(parsed.id));
    }

    if (parsed.method === 'tools/call') {
      const handled = await maybeInterceptToolCall(frame, parsed);
      if (handled) return;
    }

    await writeToChild(encodeFrame(frame.mode, frame.json));
  }

  async function maybeInterceptToolCall(frame: Frame, message: JsonRpcMessage): Promise<boolean> {
    const call = readToolCall(message.params);
    if (!call) return false;

    const decision = evaluatePolicy(
      options.policy,
      { server: options.serverName, tool: call.name, arguments: call.arguments },
      { sessionApprovals: options.sessionApprovals },
    );
    const resolved = await resolveConfirm(decision, {
      prompt: `[agent-tool-ledger] Allow ${options.serverName}/${call.name}? Rule ${decision.ruleId ?? 'default'}. [y/N]`,
      timeoutMs: options.confirmTimeoutMs,
      ttyEnabled: options.confirmTty,
      ...(options.ttyOpener ? { openTty: options.ttyOpener } : {}),
    });

    const argFindings = options.scanArguments ? scanValue(call.arguments, false).findings : [];
    const argumentKeys = safeArgumentKeys(call.arguments);
    const argsBytes = jsonByteLength(call.arguments);

    if (resolved.action === 'block') {
      if (!isRequestId(message.id)) {
        log(
          `${decision.effect} server=${options.serverName} tool=${call.name} outcome=blocked rule=${decision.ruleId ?? '-'}`,
        );
        appendCall({
          tool: call.name,
          effect: decision.effect,
          via: resolved.via,
          outcome: 'blocked',
          ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
          ...(decision.reason ? { reason: decision.reason } : {}),
          ...(resolved.confirmResolution ? { confirmResolution: resolved.confirmResolution } : {}),
          argsBytes,
          argumentKeys,
          suspectedLeaks: locatedLeaks([{ location: 'arguments', findings: argFindings }]),
          redacted: false,
          isError: true,
        });
        return true;
      }

      const text = formatBlockMessage({
        server: options.serverName,
        tool: call.name,
        effect: decision.effect === 'confirm' ? 'confirm' : 'deny',
        ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
        via: decision.via,
        timeoutMs: options.confirmTimeoutMs,
        ...(resolved.confirmResolution ? { confirmResolution: resolved.confirmResolution } : {}),
      });
      const response = toolErrorResult(message.id, text);
      await writeToClient(encodeFrame(frame.mode, JSON.stringify(response)));
      appendCall({
        tool: call.name,
        effect: decision.effect,
        via: resolved.via,
        outcome: 'blocked',
        ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(resolved.confirmResolution ? { confirmResolution: resolved.confirmResolution } : {}),
        argsBytes,
        argumentKeys,
        resultBytes: jsonByteLength(response.result),
        isError: true,
        suspectedLeaks: locatedLeaks([{ location: 'arguments', findings: argFindings }]),
        redacted: false,
      });
      log(
        `${decision.effect} server=${options.serverName} tool=${call.name} outcome=blocked rule=${decision.ruleId ?? '-'} leaks=${leakLabel(argFindings)}`,
      );
      return true;
    }

    if (!isRequestId(message.id)) {
      await writeToChild(encodeFrame(frame.mode, frame.json));
      return true;
    }

    pending.set(pendingKey(message.id), {
      tool: call.name,
      effect: decision.effect,
      via: resolved.via,
      ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(resolved.confirmResolution ? { confirmResolution: resolved.confirmResolution } : {}),
      argsBytes,
      argumentKeys,
      argFindings,
      started: Date.now(),
    });
    await writeToChild(encodeFrame(frame.mode, frame.json));
    return true;
  }

  async function handleServerFrame(frame: Frame): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.json);
    } catch {
      await writeToClient(encodeFrame(frame.mode, frame.json));
      return;
    }
    if (!isJsonRpcMessage(parsed) || parsed.method || !isRequestId(parsed.id)) {
      await writeToClient(encodeFrame(frame.mode, frame.json));
      return;
    }

    const key = pendingKey(parsed.id);
    if (pendingLists.delete(key)) {
      if (parsed.error === undefined) {
        partialTools.push(...readToolDefinitions(parsed.result).map(measureTool));
        if (!readNextCursor(parsed.result)) {
          const tools = partialTools;
          partialTools = [];
          try {
            writeToolList(tools);
          } catch (error) {
            log(`ledger error: ${errorMessage(error)}`);
          }
        }
      }
      await writeToClient(encodeFrame(frame.mode, frame.json));
      return;
    }

    const call = pending.get(key);
    if (!call) {
      await writeToClient(encodeFrame(frame.mode, frame.json));
      return;
    }
    pending.delete(key);

    const resultScan = scanValue(parsed.result, options.redactSecrets);
    const errorScan = scanValue(parsed.error, options.redactSecrets);
    let outbound = frame.json;
    const redacted = options.redactSecrets && (resultScan.changed || errorScan.changed);
    if (redacted) {
      const next: JsonRpcMessage = { ...parsed };
      if (resultScan.changed) next.result = resultScan.value;
      if (errorScan.changed) next.error = errorScan.value;
      outbound = JSON.stringify(next);
    }

    const suspectedLeaks = locatedLeaks([
      { location: 'arguments', findings: call.argFindings },
      { location: 'result', findings: [...resultScan.findings, ...errorScan.findings] },
    ]);
    const latencyMs = Math.max(0, Date.now() - call.started);
    appendCall({
      tool: call.tool,
      effect: call.effect,
      via: call.via,
      outcome: 'forwarded',
      ...(call.ruleId ? { ruleId: call.ruleId } : {}),
      ...(call.reason ? { reason: call.reason } : {}),
      ...(call.confirmResolution ? { confirmResolution: call.confirmResolution } : {}),
      latencyMs,
      argsBytes: call.argsBytes,
      argumentKeys: call.argumentKeys,
      resultBytes: jsonByteLength(parsed.result ?? parsed.error),
      isError: isToolError(parsed),
      suspectedLeaks,
      redacted,
    });
    log(
      `${call.effect} server=${options.serverName} tool=${call.tool} outcome=forwarded rule=${call.ruleId ?? '-'} latencyMs=${latencyMs} leaks=${leakLabel(suspectedLeaks)} redacted=${redacted}`,
    );
    await writeToClient(encodeFrame(frame.mode, outbound));
  }

  function appendCall(input: {
    tool: string;
    effect: Policy['defaultEffect'];
    via: DecisionVia;
    outcome: 'forwarded' | 'blocked';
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
  }): void {
    try {
      ledger.append({
        v: 1,
        ts: new Date().toISOString(),
        type: 'tool_call',
        server: options.serverName,
        tool: input.tool,
        effect: input.effect,
        outcome: input.outcome,
        via: input.via,
        ...(input.ruleId ? { ruleId: input.ruleId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.confirmResolution ? { confirmResolution: input.confirmResolution } : {}),
        ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
        argsBytes: input.argsBytes,
        argumentKeys: input.argumentKeys,
        ...(input.resultBytes !== undefined ? { resultBytes: input.resultBytes } : {}),
        ...(input.isError !== undefined ? { isError: input.isError } : {}),
        suspectedLeaks: input.suspectedLeaks,
        redacted: input.redacted,
      });
    } catch (error) {
      log(`ledger error: ${errorMessage(error)}`);
    }
  }

  return await new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
      void Promise.all([clientChain, serverChain]).finally(() => {
        try {
          stopLedger(code);
        } catch (error) {
          log(`ledger error: ${errorMessage(error)}`);
        }
        resolve(code);
      });
    };

    child.on('error', (error) => {
      log(`failed to start ${options.command}: ${error.message}`);
      finish(1);
    });
    child.on('exit', (code) => {
      serverChain = serverChain.finally(() => {
        if (stdout.writable) stdout.end();
      });
      void serverChain.finally(() => finish(code ?? 0));
    });
  });
}

function writeBuffer(stream: Writable | null, buf: Buffer): Promise<void> {
  if (!stream) return Promise.resolve();
  return new Promise((resolve, reject) => {
    stream.write(buf, (error) => (error ? reject(error) : resolve()));
  });
}

function jsonByteLength(value: unknown): number {
  if (value === undefined) return 0;
  try {
    const json = JSON.stringify(value);
    return Buffer.byteLength(json ?? '', 'utf8');
  } catch {
    return 0;
  }
}

function isToolError(message: JsonRpcMessage): boolean {
  if (message.error !== undefined) return true;
  return isObject(message.result) && message.result.isError === true;
}

function locatedLeaks(
  groups: Array<{ location: LeakLocation; findings: SecretFinding[] }>,
): LeakRecord[] {
  const map = new Map<string, LeakRecord>();
  for (const group of groups) {
    for (const finding of group.findings) {
      const key = `${group.location}:${finding.type}`;
      const existing = map.get(key);
      if (existing) existing.count += finding.count;
      else map.set(key, { type: finding.type, location: group.location, count: finding.count });
    }
  }
  return [...map.values()].sort((a, b) =>
    a.location === b.location ? a.type.localeCompare(b.type) : a.location.localeCompare(b.location),
  );
}

function leakLabel(findings: Array<{ type: string }>): string {
  const types = [...new Set(findings.map((finding) => finding.type))];
  return types.length === 0 ? 'none' : types.join(',');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
