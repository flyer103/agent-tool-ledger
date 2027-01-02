import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { constants } from "node:fs";

import { parseArgv, type DoctorArgs, type HookArgs, type InitArgs, type ReportArgs, type SetupArgs, type WrapArgs } from "./args.js";
import { doctorExitCode, formatDoctorReport, runDoctor } from "./doctor.js";
import { setupHost } from "./setup.js";
import { detectDialect, handleHookEvent, postBlockStdout, preDenyStdout } from "./hook.js";
import { openLedger, readLedger } from "./ledger.js";
import {
  allowAllPolicy,
  isPolicyLoadFailure,
  loadPolicyFileWithWarnings,
  loadPolicyFileOrFailureWithWarnings,
  STARTER_POLICY,
  type CompiledPolicy,
} from "./policy.js";
import { ProxySession } from "./proxy.js";
import { buildReport, formatReport } from "./report.js";
import { VERSION } from "./version.js";

const HELP = `agent-tool-ledger ${VERSION}

Local stdio MCP proxy for auditing, policy enforcement, secret-leak detection,
and context-budget analysis of agent tool calls.

Usage:
  agent-tool-ledger wrap [options] -- <command> [args...]
  agent-tool-ledger hook [options]
  agent-tool-ledger report [options]
  agent-tool-ledger init [options]
  agent-tool-ledger setup claude-code|codex
  agent-tool-ledger doctor [--json] [--ledger <path>]

Wrap:
  --name <server>      Server name recorded in the ledger (default: command name)
  --policy <path>      Policy JSON (default: $AGENT_TOOL_LEDGER_POLICY, or allow all)
  --ledger <path>      Ledger JSONL (default: $AGENT_TOOL_LEDGER_PATH or ~/.agent-tool-ledger/ledger.jsonl)
  --redact-secrets     Replace secrets in tool results with [REDACTED:<rule>]

Report:
  --ledger <path>      Ledger to read
  --policy <path>      Policy JSON to validate (default: $AGENT_TOOL_LEDGER_POLICY)
  --since <duration>   Window such as 30m, 24h, 7d, 1w
  --server <name>      Only this server
  --json               Machine-readable JSON
                       Trends compares this window with the previous equal-length window.
                       With no --since, Trends compares the last 24h with the 24h before.

Hook:
  --dialect <name>     claude-code or codex (default: detect from the stdin payload)
  --host <name>        Server label for built-in tools (default: dialect name)
  --policy <path>      Policy JSON (default: $AGENT_TOOL_LEDGER_POLICY, or allow all)
  --ledger <path>      Ledger JSONL (default: $AGENT_TOOL_LEDGER_PATH or ~/.agent-tool-ledger/ledger.jsonl)
  --redact-secrets     Ask the host to replace secrets in the tool result

Init:
  --out <path>         Output path (default: ./agent-tool-ledger.policy.json)
  --force              Overwrite an existing file

Setup:
  claude-code          Write ~/.agent-tool-ledger/policy.json if missing and merge hooks into ~/.claude/settings.json
  codex                Write the home policy if missing and merge hooks into $CODEX_HOME/hooks.json (default ~/.codex/hooks.json)

Doctor:
  --json               Machine-readable JSON
  --ledger <path>      Ledger JSONL (default: $AGENT_TOOL_LEDGER_PATH or ~/.agent-tool-ledger/ledger.jsonl)
                       Check configured Claude Code, Codex, and dsh hook commands, dsh plugin peers, and last ledger writes.

Stdout of wrap is reserved for MCP JSON-RPC frames. Diagnostics go to stderr.
`;

function log(message: string): void {
  process.stderr.write(`agent-tool-ledger: ${message}\n`);
}

function resolveLedgerPath(flag: string | undefined): string {
  if (flag !== undefined) return resolve(flag);
  const fromEnv = process.env.AGENT_TOOL_LEDGER_PATH;
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  return join(homedir(), ".agent-tool-ledger", "ledger.jsonl");
}

function resolvePolicyPath(flag: string | undefined): string | undefined {
  if (flag !== undefined) return resolve(flag);
  const fromEnv = process.env.AGENT_TOOL_LEDGER_POLICY;
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv);
  return undefined;
}

function createLineWriter(stream: NodeJS.WritableStream): (line: string) => Promise<void> {
  let chain = Promise.resolve();
  return (line: string) => {
    const payload = line.endsWith("\n") ? line : `${line}\n`;
    chain = chain.then(
      () =>
        new Promise<void>((resolveWrite, reject) => {
          stream.write(payload, (err) => {
            if (err) reject(err);
            else resolveWrite();
          });
        }),
    );
    return chain;
  };
}

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

function statusFromExit(code: number | null, signal: NodeJS.Signals | null, spawnFailed: boolean): number {
  if (spawnFailed) return 127;
  if (code !== null) return code;
  if (signal !== null) {
    const num = SIGNAL_NUMBERS[signal];
    if (num !== undefined) return 128 + num;
  }
  return 1;
}

async function runWrap(opts: WrapArgs): Promise<number> {
  const ledgerPath = resolveLedgerPath(opts.ledger);
  const policyPath = resolvePolicyPath(opts.policy);
  let policy: CompiledPolicy;
  try {
    if (policyPath !== undefined) {
      const loaded = await loadPolicyFileWithWarnings(policyPath);
      policy = loaded.policy;
      for (const warning of loaded.warnings) log(warning);
    } else {
      policy = allowAllPolicy();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agent-tool-ledger: ${message}\n`);
    return 1;
  }
  const ledger = await openLedger(ledgerPath);
  const sessionId = randomUUID();
  const server = opts.name ?? basename(opts.command);

  const startRecord = {
    v: 1 as const,
    type: "session_start" as const,
    ts: new Date().toISOString(),
    sessionId,
    server,
    command: basename(opts.command),
    redactSecrets: opts.redactSecrets,
    ...(policyPath !== undefined ? { policy: policyPath } : {}),
    source: "wrap",
  };
  await ledger.append(startRecord);
  log(`session ${sessionId} server=${server} ledger=${ledgerPath}`);

  const child: ChildProcess = spawn(opts.command, opts.args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
    windowsHide: true,
  });

  let spawnFailed = false;
  let spawnMessage = "";
  const spawned = new Promise<void>((resolveSpawn) => {
    child.once("spawn", () => resolveSpawn());
    child.once("error", (err) => {
      spawnFailed = true;
      spawnMessage = err.message;
      resolveSpawn();
    });
  });

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let settleExit: () => void = () => undefined;
  const exited = new Promise<void>((resolveExit) => {
    settleExit = resolveExit;
  });
  child.on("exit", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
    settleExit();
  });
  child.on("error", (err) => {
    if (!spawnFailed) {
      spawnFailed = true;
      spawnMessage = err.message;
    }
    settleExit();
  });

  await spawned;
  if (spawnFailed) {
    log(`failed to start ${opts.command}: ${spawnMessage}`);
    await ledger.append({
      v: 1,
      type: "session_end",
      ts: new Date().toISOString(),
      sessionId,
      server,
      exitCode: null,
      source: "wrap",
    });
    await ledger.flush();
    return 127;
  }

  const session = new ProxySession({
    sessionId,
    server,
    policy,
    redactSecrets: opts.redactSecrets,
    ledger,
    log,
  });

  const stdinRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const childOut = child.stdout;
  const childIn = child.stdin;
  if (childOut === null || childIn === null) {
    throw new Error("failed to open child stdio pipes");
  }
  const stdoutRl = createInterface({ input: childOut, crlfDelay: Infinity });
  const writeClient = createLineWriter(process.stdout);
  const writeChild = createLineWriter(childIn);

  let forwarding = true;
  const onSignal = (signal: NodeJS.Signals) => {
    if (!forwarding) {
      child.kill("SIGKILL");
      return;
    }
    forwarding = false;
    log(`received ${signal}, forwarding to child`);
    child.kill(signal);
  };
  const onSigInt = () => onSignal("SIGINT");
  const onSigTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  child.on("exit", () => {
    stdinRl.close();
  });

  const pumpIn = (async () => {
    try {
      for await (const line of stdinRl) {
        const effect = await session.onClientLine(line);
        if (effect.toClient !== undefined) await writeClient(effect.toClient);
        if (effect.toChild !== undefined) {
          if (childIn.destroyed || childIn.writableEnded) continue;
          await writeChild(effect.toChild);
        }
      }
    } finally {
      if (!childIn.destroyed && !childIn.writableEnded) {
        childIn.end();
      }
    }
  })();

  const pumpOut = (async () => {
    for await (const line of stdoutRl) {
      const effect = await session.onServerLine(line);
      if (effect.toClient !== undefined) await writeClient(effect.toClient);
    }
  })();

  try {
    await Promise.all([pumpIn, pumpOut, exited]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`proxy error: ${message}`);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    stdinRl.close();
    stdoutRl.close();
  }

  const status = statusFromExit(exitCode, exitSignal, spawnFailed);
  const endRecord = {
    v: 1 as const,
    type: "session_end" as const,
    ts: new Date().toISOString(),
    sessionId,
    server,
    exitCode: spawnFailed ? null : exitCode,
    ...(exitSignal !== null ? { signal: exitSignal } : {}),
    source: "wrap",
  };
  await ledger.append(endRecord);
  await ledger.flush();
  log(`session end code=${status}`);
  return status;
}

async function runReport(opts: ReportArgs): Promise<number> {
  const policyPath = resolvePolicyPath(opts.policy);
  if (policyPath !== undefined) {
    try {
      const loaded = await loadPolicyFileWithWarnings(policyPath);
      for (const warning of loaded.warnings) log(warning);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`agent-tool-ledger: ${message}\n`);
      return 1;
    }
  }
  const ledgerPath = resolveLedgerPath(opts.ledger);
  let records;
  let skipped = 0;
  try {
    const read = await readLedger(ledgerPath);
    records = read.records;
    skipped = read.skipped;
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") {
      process.stderr.write(`agent-tool-ledger: ledger not found: ${ledgerPath}\n`);
      return 1;
    }
    throw err;
  }
  if (skipped > 0) {
    log(`skipped ${skipped} malformed ledger line(s)`);
  }

  let report;
  try {
    report = buildReport(records, {
      ...(opts.since !== undefined ? { since: opts.since } : {}),
      ...(opts.server !== undefined ? { server: opts.server } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agent-tool-ledger: ${message}\n`);
    return 2;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatReport(report, ledgerPath));
  }
  return 0;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function runHook(opts: HookArgs): Promise<number> {
  let failClosed = false;
  let raw = "";
  try {
    raw = await readStdin();
    const ledgerPath = resolveLedgerPath(opts.ledger);
    const policyPath = resolvePolicyPath(opts.policy);
    let policy: CompiledPolicy = allowAllPolicy();
    let policyError: string | undefined;
    if (policyPath !== undefined) {
      const loaded = await loadPolicyFileOrFailureWithWarnings(policyPath);
      if (isPolicyLoadFailure(loaded.result)) {
        policyError = loaded.result.error;
        policy = { ...allowAllPolicy(), failClosed: loaded.result.failClosed };
      } else {
        policy = loaded.result;
        for (const warning of loaded.warnings) log(warning);
      }
    }
    failClosed = policy.failClosed;

    let ledger;
    try {
      ledger = await openLedger(ledgerPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`ledger unavailable: ${message}`);
      if (policy.failClosed) {
        process.stderr.write("agent-tool-ledger fail-closed: ledger unavailable\n");
        return 2;
      }
      return 0;
    }

    const result = await handleHookEvent(raw, {
      ...(opts.dialect !== undefined ? { dialect: opts.dialect } : {}),
      ...(opts.host !== undefined ? { host: opts.host } : {}),
      policy,
      ...(policyError !== undefined ? { policyError } : {}),
      ledger,
      redactSecrets: opts.redactSecrets,
      log,
    });
    if (result.stdout.length > 0) process.stdout.write(result.stdout);
    await ledger.flush();
    return result.exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`hook error: ${message}`);
    if (failClosed) {
      let dialect = opts.dialect ?? "claude-code";
      let event = "PreToolUse";
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const payload = parsed as Record<string, unknown>;
          dialect = detectDialect(payload, opts.dialect);
          if (typeof payload.hook_event_name === "string" && payload.hook_event_name.length > 0) {
            event = payload.hook_event_name;
          }
        }
      } catch {
        // Keep the PreToolUse deny shape when stdin cannot be parsed.
      }
      const reason = `agent-tool-ledger fail-closed: ${message}`;
      process.stdout.write(event === "PostToolUse" ? postBlockStdout(reason) : preDenyStdout(dialect, reason));
      return 0;
    }
    return 0;
  }
}

async function runSetup(opts: SetupArgs): Promise<number> {
  try {
    const result = await setupHost(opts.host);
    if (result.wrotePolicy) process.stdout.write(`wrote ${result.policyPath}\n`);
    else process.stdout.write(`kept existing ${result.policyPath}\n`);
    if (result.wroteConfig) process.stdout.write(`updated ${result.configPath}\n`);
    else process.stdout.write(`already configured ${result.configPath}\n`);
    process.stdout.write(`hook: ${result.hookCommand}\n`);
    process.stdout.write("next: use the client, then run agent-tool-ledger report --since 24h\n");
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agent-tool-ledger: ${message}\n`);
    return 1;
  }
}

async function runDoctorCli(opts: DoctorArgs): Promise<number> {
  try {
    const report = await runDoctor({
      ...(opts.ledger !== undefined ? { ledgerPath: resolveLedgerPath(opts.ledger) } : {}),
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorReport(report));
    }
    return doctorExitCode(report);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agent-tool-ledger: ${message}\n`);
    return 1;
  }
}

async function runInit(opts: InitArgs): Promise<number> {
  const out = resolve(opts.out ?? "agent-tool-ledger.policy.json");
  if (!opts.force && (await pathExists(out))) {
    process.stderr.write(`agent-tool-ledger: ${out} already exists (pass --force to overwrite)\n`);
    return 1;
  }
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(STARTER_POLICY, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${out}\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgv(argv.slice(2));
  if (parsed.kind === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (parsed.kind === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (parsed.kind === "error") {
    process.stderr.write(`agent-tool-ledger: ${parsed.message}\n\n${HELP}`);
    // Claude Code and Codex treat hook exit 2 as BLOCK. Usage errors must not
    // deny every tool call; exit 1 is a non-blocking hook error in both hosts.
    return argv[2] === "hook" ? 1 : 2;
  }
  if (parsed.kind === "init") return runInit(parsed);
  if (parsed.kind === "setup") return runSetup(parsed);
  if (parsed.kind === "doctor") return runDoctorCli(parsed);
  if (parsed.kind === "report") return runReport(parsed);
  if (parsed.kind === "hook") return runHook(parsed);
  return runWrap(parsed);
}
