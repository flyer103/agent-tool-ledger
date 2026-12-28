#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Approval, Policy } from './domain/policy.js';
import { PolicyError } from './domain/policy.js';
import { readLedger } from './infra/ledger-store.js';
import { defaultLedgerPath, resolveUserPath } from './infra/paths.js';
import { loadPolicyFile } from './infra/policy-file.js';
import { renderStarterPolicy } from './init/template.js';
import { runProxy } from './proxy/session.js';
import { buildReport, parseSince } from './report/aggregate.js';
import { renderJson, renderText } from './report/render.js';

const HELP = `agent-tool-ledger — local stdio MCP proxy for audit, policy, and secret leaks

Usage:
  agent-tool-ledger proxy [options] -- <server-command> [args...]
  agent-tool-ledger init [--out <file>] [--force]
  agent-tool-ledger report [options]
  agent-tool-ledger --help
  agent-tool-ledger --version

Proxy options:
  --name <server>           Server name recorded in the ledger (default: command basename)
  --policy <file>           YAML policy file. Omit for default allow
  --ledger <file>           Append-only JSONL ledger (default: ~/.agent-tool-ledger/ledger.jsonl)
  --redact-secrets          Replace suspected secrets in tool results before they reach the client
  --scan-arguments true|false
                            Scan tool arguments for secrets (default: true). Values are not stored
  --approve <server>/<tool> Satisfy confirm rules for this process. Repeatable
  --confirm-timeout-ms <n>  Controlling-terminal prompt timeout (default: 30000)
  --confirm-tty true|false  Ask on /dev/tty when a confirm rule matches (default: false)
                            --scan-arguments=false and --no-confirm-tty are accepted

  AGENT_TOOL_LEDGER_APPROVE=server/tool,server/tool
                            Same as --approve, for this process

Report options:
  --ledger <file>           Ledger to read
  --since <window>          30m, 24h, 7d, 2w, or an ISO date
  --server <name>           Only this server
  --format text|json        Default: text

Stdio rules:
  proxy writes MCP frames only to stdout. Diagnostics go to stderr.
  init and report write their output to stdout.

Confirmation:
  stdin is the MCP transport, so proxy never prompts there.
  confirm rules deny the call unless --approve, AGENT_TOOL_LEDGER_APPROVE,
  or a policy approval allows it. Pass --confirm-tty true to ask on /dev/tty.
  Approvals never override deny.
`;

export type ParsedCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'error'; message: string }
  | { kind: 'init'; out: string; force: boolean }
  | { kind: 'report'; ledger: string; since?: string; server?: string; format: 'text' | 'json' }
  | {
      kind: 'proxy';
      name?: string;
      policy?: string;
      ledger: string;
      redactSecrets: boolean;
      scanArguments: boolean;
      approve: string[];
      confirmTimeoutMs: number;
      confirmTty: boolean;
      command: string;
      args: string[];
    };

export function parseCommand(argv: string[]): ParsedCommand {
  if (argv.length === 0 || argv[0] === 'help' || isHelp(argv)) return { kind: 'help' };
  const head = argv[0];
  if (head === '--version' || head === '-v' || head === 'version') return { kind: 'version' };
  if (head === undefined) return { kind: 'help' };
  const rest = argv.slice(1);
  if (head === 'init') return parseInit(rest);
  if (head === 'report') return parseReport(rest);
  if (head === 'proxy') return parseProxy(rest);
  return { kind: 'error', message: `unknown command "${head}". See agent-tool-ledger --help.` };
}

export function parseApprovalSpecs(specs: readonly string[]): Approval[] {
  return specs.map((spec) => {
    const slash = spec.indexOf('/');
    if (slash <= 0 || slash === spec.length - 1) {
      throw new Error(`invalid approval "${spec}". Expected server/tool.`);
    }
    return { server: spec.slice(0, slash), tool: spec.slice(slash + 1) };
  });
}

export function approvalSpecsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const raw = env.AGENT_TOOL_LEDGER_APPROVE;
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export async function main(
  argv: string[],
  io?: { stdout?: Writable; stderr?: Writable; env?: NodeJS.ProcessEnv },
): Promise<number> {
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const env = io?.env ?? process.env;
  const parsed = parseCommand(argv);
  if (parsed.kind === 'help') {
    stdout.write(HELP);
    return 0;
  }
  if (parsed.kind === 'version') {
    stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (parsed.kind === 'error') {
    stderr.write(`${parsed.message}\n`);
    return 1;
  }

  try {
    if (parsed.kind === 'init') {
      const target = writeStarterPolicy(parsed.out, parsed.force);
      stdout.write(`Wrote ${target}\n`);
      return 0;
    }
    if (parsed.kind === 'report') {
      stdout.write(renderReport(parsed));
      return 0;
    }
    const approvals = parseApprovalSpecs([...parsed.approve, ...approvalSpecsFromEnv(env)]);
    const policy = parsed.policy
      ? loadPolicyFile(resolveUserPath(parsed.policy))
      : allowAllPolicy();
    return await runProxy({
      serverName: parsed.name && parsed.name.length > 0 ? parsed.name : basename(parsed.command),
      command: parsed.command,
      args: parsed.args,
      policy,
      ...(parsed.policy ? { policyPath: resolveUserPath(parsed.policy) } : {}),
      ledgerPath: resolveUserPath(parsed.ledger),
      redactSecrets: parsed.redactSecrets,
      scanArguments: parsed.scanArguments,
      confirmTty: parsed.confirmTty,
      sessionApprovals: approvals,
      confirmTimeoutMs: parsed.confirmTimeoutMs,
      stdout,
      stderr,
    });
  } catch (error) {
    const message =
      error instanceof PolicyError || error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);
    return 1;
  }
}

export function writeStarterPolicy(out: string, force: boolean): string {
  const target = resolveUserPath(out);
  if (existsSync(target) && !force) {
    throw new Error(`refusing to overwrite ${target}. Pass --force to replace it.`);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderStarterPolicy(), 'utf8');
  return target;
}

function renderReport(parsed: Extract<ParsedCommand, { kind: 'report' }>): string {
  const since = parsed.since ? parseSince(parsed.since) : null;
  const ledgerPath = resolveUserPath(parsed.ledger);
  const ledger = readLedger(ledgerPath);
  const report = buildReport({
    ledgerPath,
    records: ledger.records,
    skippedLines: ledger.skipped,
    since,
    sinceLabel: parsed.since ?? null,
    server: parsed.server ?? null,
  });
  return parsed.format === 'json' ? renderJson(report) : renderText(report);
}

function parseInit(argv: string[]): ParsedCommand {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        out: { type: 'string', default: 'agent-tool-ledger.yaml' },
        force: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    return {
      kind: 'init',
      out: values.out ?? 'agent-tool-ledger.yaml',
      force: values.force ?? false,
    };
  } catch (error) {
    return { kind: 'error', message: errorMessage(error) };
  }
}

function parseReport(argv: string[]): ParsedCommand {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        ledger: { type: 'string', default: defaultLedgerPath() },
        since: { type: 'string' },
        server: { type: 'string' },
        format: { type: 'string', default: 'text' },
      },
      strict: true,
      allowPositionals: false,
    });
    const format = values.format ?? 'text';
    if (format !== 'text' && format !== 'json') {
      return { kind: 'error', message: 'invalid --format. Use text or json.' };
    }
    return {
      kind: 'report',
      ledger: values.ledger ?? defaultLedgerPath(),
      ...(values.since ? { since: values.since } : {}),
      ...(values.server ? { server: values.server } : {}),
      format,
    };
  } catch (error) {
    return { kind: 'error', message: errorMessage(error) };
  }
}

function parseProxy(argv: string[]): ParsedCommand {
  try {
    const { values, positionals } = parseArgs({
      args: normalizeBooleanFlags(argv, ['scan-arguments', 'confirm-tty']),
      options: {
        name: { type: 'string' },
        policy: { type: 'string' },
        ledger: { type: 'string', default: defaultLedgerPath() },
        'redact-secrets': { type: 'boolean', default: false },
        'scan-arguments': { type: 'string' },
        approve: { type: 'string', multiple: true },
        'confirm-timeout-ms': { type: 'string' },
        'confirm-tty': { type: 'string' },
      },
      strict: true,
      allowPositionals: true,
    });
    const command = positionals[0];
    if (!command) {
      return {
        kind: 'error',
        message:
          'missing server command. Usage: agent-tool-ledger proxy [options] -- <command> [args...]',
      };
    }
    const timeout = parseTimeout(values['confirm-timeout-ms']);
    if (typeof timeout !== 'number') return timeout;
    const scanArguments = parseBool(values['scan-arguments'], true, '--scan-arguments');
    if (typeof scanArguments !== 'boolean') return scanArguments;
    const confirmTty = parseBool(values['confirm-tty'], false, '--confirm-tty');
    if (typeof confirmTty !== 'boolean') return confirmTty;
    return {
      kind: 'proxy',
      ...(values.name ? { name: values.name } : {}),
      ...(values.policy ? { policy: values.policy } : {}),
      ledger: values.ledger ?? defaultLedgerPath(),
      redactSecrets: values['redact-secrets'] ?? false,
      scanArguments,
      approve: asList(values.approve),
      confirmTimeoutMs: timeout,
      confirmTty,
      command,
      args: positionals.slice(1),
    };
  } catch (error) {
    return { kind: 'error', message: errorMessage(error) };
  }
}

function normalizeBooleanFlags(argv: string[], names: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === '--') {
      result.push(...argv.slice(index));
      break;
    }
    const rewritten = rewriteBooleanFlag(token, names);
    if (rewritten) {
      result.push(...rewritten);
      continue;
    }
    result.push(token);
  }
  return result;
}

function rewriteBooleanFlag(token: string, names: string[]): [string, string] | null {
  for (const name of names) {
    if (token === `--${name}=true` || token === `--${name}=false`) {
      return [`--${name}`, token.endsWith('true') ? 'true' : 'false'];
    }
    if (token === `--no-${name}`) return [`--${name}`, 'false'];
  }
  return null;
}

function parseBool(
  value: string | undefined,
  fallback: boolean,
  flag: string,
): boolean | ParsedCommand {
  if (value === undefined) return fallback;
  if (value === 'true' || value === 'false') return value === 'true';
  return { kind: 'error', message: `invalid ${flag}. Use true or false.` };
}

function parseTimeout(value: string | undefined): number | ParsedCommand {
  if (value === undefined) return 30_000;
  if (!/^\d+$/.test(value)) {
    return {
      kind: 'error',
      message: 'invalid --confirm-timeout-ms. Expected a non-negative integer.',
    };
  }
  const timeout = Number(value);
  if (timeout > 600_000) {
    return { kind: 'error', message: 'invalid --confirm-timeout-ms. Maximum is 600000.' };
  }
  return timeout;
}

function asList(value: string | string[] | boolean | undefined): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value;
  return [];
}

function isHelp(argv: string[]): boolean {
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  return flags.includes('--help') || flags.includes('-h');
}

function allowAllPolicy(): Policy {
  return { version: 1, defaultEffect: 'allow', rules: [], approvals: [] };
}

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(resolve(here, '..', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      process.stderr.write(`${errorMessage(error)}\n`);
      process.exit(1);
    });
}
