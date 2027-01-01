import { spawn } from "node:child_process";
import { access, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";

import { readLedger } from "./ledger.js";
import { formatLocalTimestamp } from "./report.js";
import {
  claudeSettingsPath,
  codexHooksPath,
  collectHookCommands,
  dshHomePath,
  dshHooksPath,
  inspectJsonObjectFile,
  isRecord,
} from "./setup.js";

export type CheckStatus = "ok" | "warn" | "fail" | "skipped";

export type CheckReason = "not_installed" | "unreadable" | "parse_error" | "broken" | "mismatch" | "stale";

export interface CheckResult {
  id: string;
  status: CheckStatus;
  summary: string;
  reason?: CheckReason;
  hint?: string;
  path?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: CheckResult[];
}

export interface DoctorOptions {
  home?: string;
  ledgerPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /** Override the macOS Desktop app CLI path. Tests use this; production uses `DSH_APP_CLI`. */
  dshFallbackCli?: string;
}

const DSH_HOOK_PACKAGES = ["@deepseek-ai/dsh-hooks-claude-code", "@deepseek-ai/dsh-hook-protocol"] as const;
export const DSH_APP_CLI = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
const VERSION_TIMEOUT_MS = 5_000;
const STALE_MS = 24 * 60 * 60 * 1000;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RUNTIME_VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;

function check(
  id: string,
  status: CheckStatus,
  summary: string,
  extra: { reason?: CheckReason; hint?: string; path?: string } = {},
): CheckResult {
  const result: CheckResult = { id, status, summary };
  if (extra.reason !== undefined) result.reason = extra.reason;
  if (extra.hint !== undefined) result.hint = extra.hint;
  if (extra.path !== undefined) result.path = extra.path;
  return result;
}

function envOf(opts: DoctorOptions): NodeJS.ProcessEnv {
  return opts.env ?? process.env;
}

function homeOf(opts: DoctorOptions): string {
  return opts.home ?? homedir();
}

function ledgerPathOf(opts: DoctorOptions): string {
  if (opts.ledgerPath !== undefined) return opts.ledgerPath;
  const fromEnv = envOf(opts).AGENT_TOOL_LEDGER_PATH;
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return join(homeOf(opts), ".agent-tool-ledger", "ledger.jsonl");
}

/** Split a hook command into argv, honoring single and double quotes. */
export function splitCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (escaped) current += "\\";
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function expandHome(token: string, home: string): string {
  if (token === "$HOME" || token === "${HOME}") return home;
  if (token.startsWith("$HOME/")) return join(home, token.slice("$HOME/".length));
  if (token.startsWith("${HOME}/")) return join(home, token.slice("${HOME}/".length));
  return token;
}

export function parseHookArgv(command: string, home: string): string[] {
  return splitCommand(command).map((token) => expandHome(token, home));
}

export function isLedgerHookCommand(command: string, home = homedir()): boolean {
  const argv = parseHookArgv(command, home);
  const hookIndex = argv.indexOf("hook");
  if (hookIndex < 1) return false;
  const prefix = argv.slice(0, hookIndex);
  return prefix.some((token) => {
    const name = basename(token);
    return name === "agent-tool-ledger" || token.includes("agent-tool-ledger") || name === "cli.js";
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

async function resolveExecutable(name: string, pathEnv: string): Promise<string | undefined> {
  if (name.length === 0) return undefined;
  if (isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    return (await isExecutable(name)) ? name : undefined;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function looksLikeScript(token: string): boolean {
  if (token.startsWith("-")) return false;
  return token.endsWith(".js") || token.endsWith(".mjs") || token.endsWith(".cjs") || token.includes("/") || token.includes("\\");
}

function referencedScripts(argv: string[]): string[] {
  const scripts: string[] = [];
  const exe = argv[0];
  if (exe === undefined) return scripts;
  const exeName = basename(exe);
  if ((exeName === "node" || exeName === "nodejs") && argv[1] !== undefined && looksLikeScript(argv[1])) {
    scripts.push(argv[1]);
  }
  for (const token of argv.slice(1)) {
    if (isScriptPath(token) && (isAbsolute(token) || token.includes("/"))) {
      if (!scripts.includes(token)) scripts.push(token);
    }
  }
  return scripts;
}

function isScriptPath(token: string): boolean {
  return token.endsWith(".js") || token.endsWith(".mjs") || token.endsWith(".cjs");
}

/** First argv that looks like a ledger script. Never returns flags or other hook args. */
export function probedScriptPath(argv: string[]): string | undefined {
  for (const token of argv) {
    if (isScriptPath(token)) return token;
  }
  return undefined;
}

function versionArgv(argv: string[]): { command: string; args: string[] } | undefined {
  const command = argv[0];
  if (command === undefined) return undefined;
  const script = probedScriptPath(argv);
  if (script !== undefined && script !== command) return { command, args: [script, "--version"] };
  return { command, args: ["--version"] };
}

function versionProbeLabel(executable: string, script: string | undefined): string {
  return script !== undefined ? `${executable} ${script}` : executable;
}

function runCaptured(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: { code: number | null; stdout: string; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout, stderr, error: `${command} timed out` });
    }, VERSION_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ code: null, stdout, stderr, error: err.message });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr });
    });
  });
}

async function checkLedgerHookCommand(
  host: string,
  event: string,
  command: string,
  configPath: string,
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<CheckResult[]> {
  const idBase = `${host}.${event}`;
  const argv = parseHookArgv(command, home);
  if (argv.length === 0) {
    return [
      check(idBase, "fail", `broken: empty hook command in ${configPath}`, {
        reason: "broken",
        path: configPath,
        hint: `rewrite the ledger hook command in ${configPath}`,
      }),
    ];
  }

  const results: CheckResult[] = [];
  const executable = argv[0]!;
  const resolved = await resolveExecutable(executable, env.PATH ?? "");
  if (resolved === undefined) {
    const absolute = isAbsolute(executable);
    results.push(
      check(
        `${idBase}.executable`,
        "fail",
        absolute
          ? `broken: executable missing or not executable: ${executable}`
          : `broken: executable not found on PATH: ${executable}`,
        {
          reason: "broken",
          path: configPath,
          hint: absolute
            ? `restore ${executable} or rewrite the hook command in ${configPath}`
            : `install agent-tool-ledger on PATH or pin an absolute node + cli.js path in ${configPath}`,
        },
      ),
    );
  } else {
    results.push(check(`${idBase}.executable`, "ok", `executable resolves: ${resolved}`, { path: configPath }));
  }

  for (const script of referencedScripts(argv)) {
    if (await pathExists(script)) {
      results.push(check(`${idBase}.script`, "ok", `script exists: ${script}`, { path: script }));
    } else {
      results.push(
        check(`${idBase}.script`, "fail", `broken: referenced script missing: ${script}`, {
          reason: "broken",
          path: script,
          hint: `restore ${script} or rewrite the hook command in ${configPath}`,
        }),
      );
    }
  }

  const probe = versionArgv(argv);
  if (probe !== undefined && resolved !== undefined) {
    const ran = await runCaptured(probe.command, probe.args, env);
    const version = ran.stdout.trim() || ran.stderr.trim();
    if (ran.error !== undefined || ran.code !== 0 || version.length === 0) {
      const detail = ran.error ?? (ran.code !== 0 ? `exit ${ran.code}` : "empty --version output");
      const script = probedScriptPath(argv);
      const label = versionProbeLabel(resolved, script);
      const scriptHint =
        script !== undefined
          ? `fix ${script} or the hook command in ${configPath} so the ledger binary runs`
          : `fix the hook command in ${configPath} so the ledger binary runs`;
      results.push(
        check(`${idBase}.version`, "fail", `broken: ${label} --version failed (${detail})`, {
          reason: "broken",
          path: script ?? configPath,
          hint: scriptHint,
        }),
      );
    } else {
      results.push(check(`${idBase}.version`, "ok", `ledger --version: ${version.split("\n")[0]}`, { path: configPath }));
    }
  }

  return results;
}

async function checkHookConfig(
  host: string,
  configPath: string,
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<{ checks: CheckResult[]; configured: boolean }> {
  const read = await inspectJsonObjectFile(configPath);
  if (read.status === "missing") {
    return {
      configured: false,
      checks: [
        check(`${host}.config`, "skipped", `not installed: ${configPath}`, {
          reason: "not_installed",
          path: configPath,
        }),
      ],
    };
  }
  if (read.status === "unreadable") {
    return {
      configured: false,
      checks: [
        check(`${host}.config`, "fail", `unreadable: ${read.error}`, {
          reason: "unreadable",
          path: configPath,
          hint: `fix permissions on ${configPath}`,
        }),
      ],
    };
  }
  if (read.status === "parse_error") {
    return {
      configured: false,
      checks: [
        check(`${host}.config`, "fail", `parse error: ${read.error}`, {
          reason: "parse_error",
          path: configPath,
          hint: `repair JSON in ${configPath}`,
        }),
      ],
    };
  }

  const commands = collectHookCommands(read.value.hooks).filter((entry) => isLedgerHookCommand(entry.command, home));
  if (commands.length === 0) {
    return {
      configured: false,
      checks: [
        check(`${host}.config`, "skipped", `not installed: no ledger hook in ${configPath}`, {
          reason: "not_installed",
          path: configPath,
        }),
      ],
    };
  }

  const checks: CheckResult[] = [
    check(`${host}.config`, "ok", `ledger hooks found in ${configPath}`, { path: configPath }),
  ];
  for (const entry of commands) {
    checks.push(...(await checkLedgerHookCommand(host, entry.event, entry.command, configPath, home, env)));
  }
  return { configured: true, checks };
}

function isExactVersion(range: string): boolean {
  return EXACT_VERSION.test(range);
}

function isDshRuntimePeer(name: string): boolean {
  return name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-");
}

export function peerMismatches(pkg: Record<string, unknown>, runtimeVersion: string): string[] {
  const mismatches: string[] = [];
  const engines = isRecord(pkg.engines) ? pkg.engines : undefined;
  if (engines !== undefined && typeof engines.dsh === "string" && isExactVersion(engines.dsh) && engines.dsh !== runtimeVersion) {
    mismatches.push(`engines.dsh ${engines.dsh}`);
  }
  const peers = isRecord(pkg.peerDependencies) ? pkg.peerDependencies : undefined;
  if (peers !== undefined) {
    for (const [name, range] of Object.entries(peers)) {
      if (!isDshRuntimePeer(name) || typeof range !== "string") continue;
      if (isExactVersion(range) && range !== runtimeVersion) {
        mismatches.push(`${name}@${range}`);
      }
    }
  }
  if (typeof pkg.version === "string" && pkg.version !== runtimeVersion) {
    mismatches.push(`installed ${pkg.version}`);
  }
  return mismatches;
}

async function listProfileDirs(dshHome: string): Promise<string[]> {
  const root = join(dshHome, "profiles");
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") return [];
    throw err;
  }
}

async function resolveDshCli(env: NodeJS.ProcessEnv, fallbackCli: string): Promise<string | undefined> {
  const onPath = await resolveExecutable("dsh", env.PATH ?? "");
  if (onPath !== undefined) return onPath;
  if (await isExecutable(fallbackCli)) return fallbackCli;
  return undefined;
}

async function readDshRuntimeVersion(
  env: NodeJS.ProcessEnv,
  fallbackCli: string,
): Promise<{ found: boolean; cli?: string; version?: string; error?: string }> {
  const resolved = await resolveDshCli(env, fallbackCli);
  if (resolved === undefined) return { found: false };
  const ran = await runCaptured(resolved, ["--version"], env);
  if (ran.error !== undefined || ran.code !== 0) {
    return { found: true, cli: resolved, error: ran.error ?? `dsh --version exited ${ran.code}` };
  }
  const text = `${ran.stdout}\n${ran.stderr}`;
  const match = text.match(RUNTIME_VERSION);
  if (match === null) return { found: true, cli: resolved, error: "dsh --version did not print a version" };
  return { found: true, cli: resolved, version: match[0] };
}

async function checkDshPlugins(
  home: string,
  env: NodeJS.ProcessEnv,
  dshHooksConfigured: boolean,
  fallbackCli: string,
): Promise<CheckResult[]> {
  const runtime = await readDshRuntimeVersion(env, fallbackCli);
  if (!runtime.found) {
    if (dshHooksConfigured) {
      return [
        check("dsh.runtime", "warn", "peer check skipped: dsh not on PATH and Desktop app CLI not found", {
          reason: "not_installed",
          hint: `put dsh on PATH (for example /usr/local/bin) or install the Desktop app CLI at ${fallbackCli}`,
        }),
      ];
    }
    return [
      check("dsh.runtime", "skipped", "not installed: dsh not on PATH", {
        reason: "not_installed",
      }),
    ];
  }
  if (runtime.version === undefined) {
    return [
      check("dsh.runtime", "fail", `broken: ${runtime.error ?? "dsh --version failed"}`, {
        reason: "broken",
        hint: "reinstall dsh so `dsh --version` works",
      }),
    ];
  }

  const runtimeLabel =
    runtime.cli === fallbackCli
      ? `dsh runtime ${runtime.version} (${runtime.cli})`
      : `dsh runtime ${runtime.version}`;
  const checks: CheckResult[] = [check("dsh.runtime", "ok", runtimeLabel)];
  const dshHome = dshHomePath(home, env.DSH_HOME);
  let profileDirs: string[];
  try {
    profileDirs = await listProfileDirs(dshHome);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [
      ...checks,
      check("dsh.profiles", "fail", `unreadable: ${join(dshHome, "profiles")}: ${message}`, {
        reason: "unreadable",
        path: join(dshHome, "profiles"),
        hint: `fix permissions on ${join(dshHome, "profiles")}`,
      }),
    ];
  }

  let sawPlugin = false;
  for (const profileDir of profileDirs) {
    const profileName = basename(profileDir);
    const profilePkgPath = join(profileDir, "package.json");
    const profileRead = await inspectJsonObjectFile(profilePkgPath);
    if (profileRead.status === "missing") continue;
    if (profileRead.status === "unreadable") {
      checks.push(
        check(`dsh.profile.${profileName}`, "fail", `unreadable: ${profileRead.error}`, {
          reason: "unreadable",
          path: profilePkgPath,
          hint: `fix permissions on ${profilePkgPath}`,
        }),
      );
      continue;
    }
    if (profileRead.status === "parse_error") {
      checks.push(
        check(`dsh.profile.${profileName}`, "fail", `parse error: ${profileRead.error}`, {
          reason: "parse_error",
          path: profilePkgPath,
          hint: `repair JSON in ${profilePkgPath}`,
        }),
      );
      continue;
    }

    const declared = isRecord(profileRead.value.dependencies) ? profileRead.value.dependencies : {};
    for (const pkgName of DSH_HOOK_PACKAGES) {
      const installedPath = join(profileDir, "node_modules", pkgName, "package.json");
      const installedRead = await inspectJsonObjectFile(installedPath);
      const declaredHere = typeof declared[pkgName] === "string";
      if (installedRead.status === "missing" && !declaredHere) continue;
      sawPlugin = true;
      if (installedRead.status === "missing") {
        checks.push(
          check(`dsh.profile.${profileName}.${pkgName}`, "fail", `broken: ${pkgName} declared but missing at ${installedPath}`, {
            reason: "broken",
            path: installedPath,
            hint: dshFixCommand(profileName, runtime.version),
          }),
        );
        continue;
      }
      if (installedRead.status === "unreadable") {
        checks.push(
          check(`dsh.profile.${profileName}.${pkgName}`, "fail", `unreadable: ${installedRead.error}`, {
            reason: "unreadable",
            path: installedPath,
            hint: `fix permissions on ${installedPath}`,
          }),
        );
        continue;
      }
      if (installedRead.status === "parse_error") {
        checks.push(
          check(`dsh.profile.${profileName}.${pkgName}`, "fail", `parse error: ${installedRead.error}`, {
            reason: "parse_error",
            path: installedPath,
            hint: `reinstall ${pkgName} in profile ${profileName}`,
          }),
        );
        continue;
      }

      const mismatches = peerMismatches(installedRead.value, runtime.version);
      if (mismatches.length > 0) {
        checks.push(
          check(
            `dsh.profile.${profileName}.${pkgName}`,
            "fail",
            `mismatch: ${pkgName} peers/version do not match dsh ${runtime.version} (${mismatches.join(", ")})`,
            {
              reason: "mismatch",
              path: installedPath,
              hint: `${dshFixCommand(profileName, runtime.version)}; then restart dsh`,
            },
          ),
        );
      } else {
        const version = typeof installedRead.value.version === "string" ? installedRead.value.version : "unknown";
        checks.push(
          check(`dsh.profile.${profileName}.${pkgName}`, "ok", `${pkgName}@${version} matches dsh ${runtime.version}`, {
            path: installedPath,
          }),
        );
      }
    }
  }

  if (!sawPlugin) {
    if (dshHooksConfigured) {
      checks.push(
        check("dsh.plugins", "fail", `broken: dsh-hooks.json is configured but hook plugins are not installed under ${dshHome}`, {
          reason: "broken",
          path: dshHome,
          hint: `${dshFixCommand("desktop", runtime.version)}; then restart dsh`,
        }),
      );
    } else {
      checks.push(
        check("dsh.plugins", "skipped", `not installed: no dsh hook plugins under ${dshHome}`, {
          reason: "not_installed",
          path: dshHome,
        }),
      );
    }
  }

  return checks;
}

function dshFixCommand(profile: string, version: string): string {
  return `dsh plugin --profile ${profile} add @deepseek-ai/dsh-hooks-claude-code@${version} @deepseek-ai/dsh-hook-protocol@${version}`;
}

/** dsh hook records keep source `hook:claude-code`; `--host dsh` sets `server` to `dsh`. */
export function ledgerWriteKey(record: { source?: string; server: string }): string {
  if (record.server === "dsh") return "dsh";
  return record.source ?? "unknown";
}

async function checkLedgerWrites(
  ledgerPath: string,
  configuredSources: string[],
  now: number,
): Promise<CheckResult[]> {
  if (!(await pathExists(ledgerPath))) {
    if (configuredSources.length === 0) {
      return [
        check("ledger", "skipped", `not installed: ${ledgerPath}`, {
          reason: "not_installed",
          path: ledgerPath,
        }),
      ];
    }
    return [
      check("ledger", "warn", `no ledger writes yet: ${ledgerPath}`, {
        reason: "stale",
        path: ledgerPath,
        hint: "run a tool call in the configured client, then re-run doctor",
      }),
    ];
  }

  let records;
  try {
    const read = await readLedger(ledgerPath);
    records = read.records;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [
      check("ledger", "fail", `unreadable: ${ledgerPath}: ${message}`, {
        reason: "unreadable",
        path: ledgerPath,
        hint: `fix permissions on ${ledgerPath}`,
      }),
    ];
  }

  const lastBySource = new Map<string, string>();
  for (const record of records) {
    const source = ledgerWriteKey(record);
    const previous = lastBySource.get(source);
    if (previous === undefined || record.ts > previous) lastBySource.set(source, record.ts);
  }

  const checks: CheckResult[] = [];
  const sources = new Set([...lastBySource.keys(), ...configuredSources]);
  if (sources.size === 0) {
    checks.push(check("ledger", "ok", `ledger present with no records: ${ledgerPath}`, { path: ledgerPath }));
    return checks;
  }

  for (const source of [...sources].sort()) {
    const last = lastBySource.get(source);
    if (last === undefined) {
      checks.push(
        check(`ledger.${source}`, "warn", `no ledger writes for ${source}`, {
          reason: "stale",
          path: ledgerPath,
          hint: `run a ${source} tool call, then re-run doctor`,
        }),
      );
      continue;
    }
    const ageMs = now - Date.parse(last);
    const stamp = formatLocalTimestamp(last);
    if (configuredSources.includes(source) && Number.isFinite(ageMs) && ageMs > STALE_MS) {
      checks.push(
        check(`ledger.${source}`, "warn", `last write ${stamp} (${source}); older than 24h`, {
          reason: "stale",
          path: ledgerPath,
          hint: `if ${source} should still be recording, re-run doctor after a new tool call`,
        }),
      );
    } else {
      checks.push(check(`ledger.${source}`, "ok", `last write ${stamp} (${source})`, { path: ledgerPath }));
    }
  }
  return checks;
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const home = homeOf(opts);
  const env = envOf(opts);
  const now = opts.now ?? Date.now();
  const checks: CheckResult[] = [];

  const claude = await checkHookConfig("claude-code", claudeSettingsPath(home), home, env);
  const codex = await checkHookConfig("codex", codexHooksPath(home, env.CODEX_HOME), home, env);
  const dsh = await checkHookConfig("dsh", dshHooksPath(home), home, env);
  checks.push(...claude.checks, ...codex.checks, ...dsh.checks);
  const fallbackCli =
    opts.dshFallbackCli ??
    (env.AGENT_TOOL_LEDGER_DSH_APP_CLI !== undefined && env.AGENT_TOOL_LEDGER_DSH_APP_CLI.length > 0
      ? env.AGENT_TOOL_LEDGER_DSH_APP_CLI
      : DSH_APP_CLI);
  checks.push(...(await checkDshPlugins(home, env, dsh.configured, fallbackCli)));

  const configuredSources: string[] = [];
  if (claude.configured) configuredSources.push("hook:claude-code");
  if (codex.configured) configuredSources.push("hook:codex");
  if (dsh.configured) configuredSources.push("dsh");
  checks.push(...(await checkLedgerWrites(ledgerPathOf(opts), configuredSources, now)));

  return { ok: checks.every((entry) => entry.status !== "fail"), checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  for (const entry of report.checks) {
    const status = entry.status === "skipped" ? "skipped" : entry.status;
    lines.push(`${status.padEnd(8)} ${entry.id}  ${entry.summary}`);
    if (entry.hint !== undefined && (entry.status === "fail" || entry.status === "warn")) {
      lines.push(`         fix: ${entry.hint}`);
    }
  }
  const failed = report.checks.filter((entry) => entry.status === "fail").length;
  const warned = report.checks.filter((entry) => entry.status === "warn").length;
  lines.push(report.ok ? `doctor: ok${warned > 0 ? ` (${warned} warning(s))` : ""}` : `doctor: ${failed} failure(s)`);
  return `${lines.join("\n")}\n`;
}

export function doctorExitCode(report: DoctorReport): number {
  return report.ok ? 0 : 1;
}
