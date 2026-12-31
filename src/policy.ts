import { readFile } from "node:fs/promises";

import type { Decision } from "./types.js";

/** Allowed keys on a policy object. Runtime validator and PolicyInput stay in lockstep. */
export const POLICY_KEYS = ["defaultAction", "secretAction", "failClosed", "recordMatchedArgs", "rules"] as const;
export type PolicyKey = (typeof POLICY_KEYS)[number];

/** Allowed keys on a rule object. Runtime validator and PolicyRuleInput stay in lockstep. */
export const RULE_KEYS = ["id", "server", "tool", "argPatterns", "action", "reason"] as const;
export type RuleKey = (typeof RULE_KEYS)[number];

export interface PolicyRuleInput {
  id?: string;
  server?: string;
  tool?: string;
  argPatterns?: string[];
  action: Decision;
  reason?: string;
}

export interface PolicyInput {
  defaultAction?: Decision;
  secretAction?: Decision;
  failClosed?: boolean;
  recordMatchedArgs?: boolean;
  rules?: PolicyRuleInput[];
}

type AssertKeys<Keys extends string, Shape> = [Exclude<Keys, keyof Shape & string>] extends [never]
  ? [Exclude<keyof Shape & string, Keys>] extends [never]
    ? true
    : never
  : never;
const _policyKeysMatch: AssertKeys<PolicyKey, PolicyInput> = true;
const _ruleKeysMatch: AssertKeys<RuleKey, PolicyRuleInput> = true;
void _policyKeysMatch;
void _ruleKeysMatch;

export interface CompiledRule {
  id: string;
  server?: string;
  tool?: string;
  argPatterns: RegExp[];
  action: Decision;
  reason?: string;
}

export type SecretAction = Decision;

export interface CompiledPolicy {
  defaultAction: Decision;
  secretAction: SecretAction;
  failClosed: boolean;
  recordMatchedArgs: boolean;
  rules: CompiledRule[];
}

export interface PolicyDecision {
  action: Decision;
  matchedRule?: string;
  reason?: string;
}

export interface CallMatchInput {
  server: string;
  tool: string;
  arguments: unknown;
}

export interface PolicyLoadFailure {
  error: string;
  failClosed: boolean;
}

const ACTIONS = new Set<Decision>(["allow", "deny", "warn", "ask"]);

export const STARTER_POLICY = {
  defaultAction: "allow",
  rules: [
    {
      id: "deny-destructive-shell",
      tool: "*shell*",
      argPatterns: ["\\brm\\s+-rf\\b", "\\bmkfs\\b", "\\bdd\\s+if="],
      action: "deny",
      reason: "Destructive shell command",
    },
    {
      id: "warn-env-and-secrets",
      tool: "*env*",
      action: "warn",
      reason: "Environment or secret-bearing tool",
    },
    {
      id: "deny-force-delete",
      tool: "*delete*",
      argPatterns: ["\"force\"\\s*:\\s*true"],
      action: "deny",
      reason: "Forced delete",
    },
  ],
} as const;

export function allowAllPolicy(): CompiledPolicy {
  return { defaultAction: "allow", secretAction: "warn", failClosed: false, recordMatchedArgs: false, rules: [] };
}

export function globMatch(pattern: string, value: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return pattern === value;
  }
  let source = "^";
  for (const ch of pattern) {
    if (ch === "*") source += "[\\s\\S]*";
    else if (ch === "?") source += "[\\s\\S]";
    else source += escapeRegex(ch);
  }
  source += "$";
  return new RegExp(source, "u").test(value);
}

function escapeRegex(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function isDecision(value: unknown): value is Decision {
  return typeof value === "string" && ACTIONS.has(value as Decision);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const prev = new Array<number>(cols);
  const curr = new Array<number>(cols);
  for (let j = 0; j < cols; j++) prev[j] = j;
  for (let i = 1; i < rows; i++) {
    curr[0] = i;
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    for (let j = 0; j < cols; j++) prev[j] = curr[j] ?? 0;
  }
  return prev[b.length] ?? 0;
}

function didYouMean(unknown: string, allowed: readonly string[]): string | undefined {
  const needle = unknown.toLowerCase();
  let best: string | undefined;
  let bestDist = Infinity;
  for (const candidate of allowed) {
    const dist = editDistance(needle, candidate.toLowerCase());
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  if (best === undefined) return undefined;
  const limit = Math.max(3, Math.floor(Math.max(unknown.length, best.length) / 3));
  if (bestDist <= limit) return best;
  return undefined;
}

function unknownFieldMessage(source: string, location: string | undefined, key: string, allowed: readonly string[]): string {
  const suggestion = didYouMean(key, allowed);
  const hint = suggestion !== undefined ? ` (did you mean ${JSON.stringify(suggestion)}?)` : "";
  const where = location !== undefined ? `${source}: ${location}` : source;
  return `${where}: unknown field ${JSON.stringify(key)}${hint}`;
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  source: string,
  location: string | undefined,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(unknownFieldMessage(source, location, key, allowed));
    }
  }
}

function optionalString(value: unknown, field: string, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${source}: ${field} must be a non-empty string`);
  }
  return value;
}

function peekFailClosed(raw: unknown): boolean {
  return isRecord(raw) && raw.failClosed === true;
}

export function parsePolicy(raw: unknown, source = "policy"): CompiledPolicy {
  if (!isRecord(raw)) {
    throw new Error(`${source}: policy must be a JSON object`);
  }
  rejectUnknownKeys(raw, POLICY_KEYS, source, undefined);
  let defaultAction: Decision = "allow";
  if (raw.defaultAction !== undefined) {
    if (!isDecision(raw.defaultAction)) {
      throw new Error(`${source}: defaultAction must be allow, deny, warn, or ask`);
    }
    defaultAction = raw.defaultAction;
  }
  let secretAction: SecretAction = "warn";
  if (raw.secretAction !== undefined) {
    if (!isDecision(raw.secretAction)) {
      throw new Error(`${source}: secretAction must be allow, deny, warn, or ask`);
    }
    secretAction = raw.secretAction;
  }
  let failClosed = false;
  if (raw.failClosed !== undefined) {
    if (typeof raw.failClosed !== "boolean") {
      throw new Error(`${source}: failClosed must be a boolean`);
    }
    failClosed = raw.failClosed;
  }
  let recordMatchedArgs = false;
  if (raw.recordMatchedArgs !== undefined) {
    if (typeof raw.recordMatchedArgs !== "boolean") {
      throw new Error(`${source}: recordMatchedArgs must be a boolean`);
    }
    recordMatchedArgs = raw.recordMatchedArgs;
  }
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) {
    throw new Error(`${source}: rules must be an array`);
  }
  const rulesIn = Array.isArray(raw.rules) ? raw.rules : [];
  const rules: CompiledRule[] = [];
  for (let i = 0; i < rulesIn.length; i++) {
    const item = rulesIn[i];
    const location = `rules[${i}]`;
    if (!isRecord(item)) {
      throw new Error(`${source}: ${location} must be an object`);
    }
    rejectUnknownKeys(item, RULE_KEYS, source, location);
    if (!isDecision(item.action)) {
      throw new Error(`${source}: ${location} action must be allow, deny, warn, or ask`);
    }
    const id = optionalString(item.id, "id", `${source}: ${location}`) ?? `rule[${i}]`;
    const server = optionalString(item.server, "server", `${source}: ${location}`);
    const tool = optionalString(item.tool, "tool", `${source}: ${location}`);
    const reason = optionalString(item.reason, "reason", `${source}: ${location}`);
    const argPatterns: RegExp[] = [];
    if (item.argPatterns !== undefined) {
      if (!Array.isArray(item.argPatterns)) {
        throw new Error(`${source}: ${location} argPatterns must be an array of regex strings`);
      }
      for (const pattern of item.argPatterns) {
        if (typeof pattern !== "string") {
          throw new Error(`${source}: ${location} argPatterns must be regex strings`);
        }
        try {
          argPatterns.push(new RegExp(pattern, "u"));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(`${source}: invalid argPattern ${JSON.stringify(pattern)} in ${location}: ${message}`);
        }
      }
    }
    const compiled: CompiledRule = { id, argPatterns, action: item.action };
    if (server !== undefined) compiled.server = server;
    if (tool !== undefined) compiled.tool = tool;
    if (reason !== undefined) compiled.reason = reason;
    rules.push(compiled);
  }
  return { defaultAction, secretAction, failClosed, recordMatchedArgs, rules };
}

async function readPolicyText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") {
      throw new Error(`policy file not found: ${path}`);
    }
    throw err;
  }
}

export async function loadPolicyFile(path: string): Promise<CompiledPolicy> {
  const text = await readPolicyText(path);
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`policy file is not valid JSON: ${path}`);
  }
  return parsePolicy(raw, path);
}

/** Load a policy, keeping failClosed from readable JSON even when validation fails. */
export async function loadPolicyFileOrFailure(path: string): Promise<CompiledPolicy | PolicyLoadFailure> {
  let text: string;
  try {
    text = await readPolicyText(path);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), failClosed: false };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return { error: `policy file is not valid JSON: ${path}`, failClosed: false };
  }
  try {
    return parsePolicy(raw, path);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), failClosed: peekFailClosed(raw) };
  }
}

export function isPolicyLoadFailure(value: CompiledPolicy | PolicyLoadFailure): value is PolicyLoadFailure {
  return "error" in value;
}

export function evaluatePolicy(policy: CompiledPolicy, input: CallMatchInput): PolicyDecision {
  const serialized = JSON.stringify(input.arguments ?? {});
  for (const rule of policy.rules) {
    if (rule.server !== undefined && !globMatch(rule.server, input.server)) continue;
    if (rule.tool !== undefined && !globMatch(rule.tool, input.tool)) continue;
    if (rule.argPatterns.length > 0) {
      const matched = rule.argPatterns.some((re) => {
        re.lastIndex = 0;
        return re.test(serialized);
      });
      if (!matched) continue;
    }
    const decision: PolicyDecision = { action: rule.action, matchedRule: rule.id };
    if (rule.reason !== undefined) decision.reason = rule.reason;
    return decision;
  }
  if (policy.defaultAction === "allow") {
    return { action: "allow" };
  }
  return {
    action: policy.defaultAction,
    matchedRule: "default",
    reason: `default policy is ${policy.defaultAction}`,
  };
}

export function blockedMessage(decision: PolicyDecision): string {
  const rule = decision.matchedRule ?? "default";
  const reason = decision.reason ?? "blocked by policy";
  return `Blocked by agent-tool-ledger policy (${rule}): ${reason}`;
}
