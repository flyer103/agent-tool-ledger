import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { STARTER_POLICY } from "./policy.js";

export type SetupHost = "claude-code" | "codex";

export interface SetupResult {
  policyPath: string;
  configPath: string;
  wrotePolicy: boolean;
  wroteConfig: boolean;
  hookCommand: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function binaryOnPath(name: string): Promise<boolean> {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir.length === 0) continue;
    if (await pathExists(join(dir, name))) return true;
  }
  return false;
}

/** Prefer `agent-tool-ledger` when that name is on PATH; otherwise pin node + this CLI. */
export async function hookCommandFor(dialect: SetupHost, policyPath: string): Promise<string> {
  const quotedPolicy = JSON.stringify(policyPath);
  if (await binaryOnPath("agent-tool-ledger")) {
    return `agent-tool-ledger hook --dialect ${dialect} --policy ${quotedPolicy}`;
  }
  const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(cliPath)} hook --dialect ${dialect} --policy ${quotedPolicy}`;
}

function hookEntry(command: string): Record<string, unknown> {
  return {
    hooks: [
      {
        type: "command",
        command,
      },
    ],
  };
}

function hookCommands(entry: unknown): string[] {
  if (!isRecord(entry) || !Array.isArray(entry.hooks)) return [];
  const commands: string[] = [];
  for (const hook of entry.hooks) {
    if (isRecord(hook) && typeof hook.command === "string") commands.push(hook.command);
  }
  return commands;
}

function isLedgerHook(entry: unknown): boolean {
  return hookCommands(entry).some((command) => command.includes("agent-tool-ledger hook"));
}

function alreadyConfigured(entries: unknown, command: string): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => hookCommands(entry).includes(command));
}

function mergeHookList(existing: unknown, command: string): unknown[] {
  const list = Array.isArray(existing) ? [...existing] : [];
  if (alreadyConfigured(list, command)) return list;
  const kept = list.filter((entry) => !isLedgerHook(entry));
  kept.push(hookEntry(command));
  return kept;
}

async function readJsonObject(path: string): Promise<Record<string, unknown>> {
  if (!(await pathExists(path))) return {};
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot read ${path}: ${message}`);
  }
  if (raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return parsed;
}

export function defaultPolicyPath(home = homedir()): string {
  return join(home, ".agent-tool-ledger", "policy.json");
}

export function claudeSettingsPath(home = homedir()): string {
  return join(home, ".claude", "settings.json");
}

export function codexHooksPath(home = homedir(), codexHome = process.env.CODEX_HOME): string {
  const root = codexHome !== undefined && codexHome.length > 0 ? codexHome : join(home, ".codex");
  return join(root, "hooks.json");
}

export async function setupHost(host: SetupHost, home = homedir()): Promise<SetupResult> {
  const policyPath = defaultPolicyPath(home);
  let wrotePolicy = false;
  if (!(await pathExists(policyPath))) {
    await mkdir(dirname(policyPath), { recursive: true });
    await writeFile(policyPath, `${JSON.stringify(STARTER_POLICY, null, 2)}\n`, "utf8");
    wrotePolicy = true;
  }

  const command = await hookCommandFor(host, policyPath);
  const configPath = host === "claude-code" ? claudeSettingsPath(home) : codexHooksPath(home);
  const config = await readJsonObject(configPath);
  const hooks = isRecord(config.hooks) ? { ...config.hooks } : {};
  const already =
    alreadyConfigured(hooks.PreToolUse, command) && alreadyConfigured(hooks.PostToolUse, command);
  hooks.PreToolUse = mergeHookList(hooks.PreToolUse, command);
  hooks.PostToolUse = mergeHookList(hooks.PostToolUse, command);
  const nextConfig = { ...config, hooks };

  let wroteConfig = false;
  if (!already) {
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, "utf8");
    wroteConfig = true;
  }

  return { policyPath, configPath, wrotePolicy, wroteConfig, hookCommand: command };
}
