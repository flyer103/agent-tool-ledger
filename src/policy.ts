import { readFile } from "node:fs/promises";

import type { Decision } from "./types.js";

export interface PolicyRuleInput {
  id?: string;
  server?: string;
  tool?: string;
  argPatterns?: string[];
  action: Decision;
  reason?: string;
}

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

function optionalString(value: unknown, field: string, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${source}: ${field} must be a non-empty string`);
  }
  return value;
}

export function parsePolicy(raw: unknown, source = "policy"): CompiledPolicy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source}: policy must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  let defaultAction: Decision = "allow";
  if (obj.defaultAction !== undefined) {
    if (!isDecision(obj.defaultAction)) {
      throw new Error(`${source}: defaultAction must be allow, deny, warn, or ask`);
    }
    defaultAction = obj.defaultAction;
  }
  let secretAction: SecretAction = "warn";
  if (obj.secretAction !== undefined) {
    if (!isDecision(obj.secretAction)) {
      throw new Error(`${source}: secretAction must be allow, deny, warn, or ask`);
    }
    secretAction = obj.secretAction;
  }
  let failClosed = false;
  if (obj.failClosed !== undefined) {
    if (typeof obj.failClosed !== "boolean") {
      throw new Error(`${source}: failClosed must be a boolean`);
    }
    failClosed = obj.failClosed;
  }
  let recordMatchedArgs = false;
  if (obj.recordMatchedArgs !== undefined) {
    if (typeof obj.recordMatchedArgs !== "boolean") {
      throw new Error(`${source}: recordMatchedArgs must be a boolean`);
    }
    recordMatchedArgs = obj.recordMatchedArgs;
  }
  if (obj.rules !== undefined && !Array.isArray(obj.rules)) {
    throw new Error(`${source}: rules must be an array`);
  }
  const rulesIn = Array.isArray(obj.rules) ? obj.rules : [];
  const rules: CompiledRule[] = [];
  for (let i = 0; i < rulesIn.length; i++) {
    const item = rulesIn[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`${source}: rule ${i} must be an object`);
    }
    const rule = item as Record<string, unknown>;
    if (!isDecision(rule.action)) {
      throw new Error(`${source}: rule ${i} action must be allow, deny, warn, or ask`);
    }
    const id = optionalString(rule.id, "id", `${source}: rule ${i}`) ?? `rule[${i}]`;
    const server = optionalString(rule.server, "server", `${source}: rule ${id}`);
    const tool = optionalString(rule.tool, "tool", `${source}: rule ${id}`);
    const reason = optionalString(rule.reason, "reason", `${source}: rule ${id}`);
    const argPatterns: RegExp[] = [];
    if (rule.argPatterns !== undefined) {
      if (!Array.isArray(rule.argPatterns)) {
        throw new Error(`${source}: rule ${id} argPatterns must be an array of regex strings`);
      }
      for (const pattern of rule.argPatterns) {
        if (typeof pattern !== "string") {
          throw new Error(`${source}: rule ${id} argPatterns must be regex strings`);
        }
        try {
          argPatterns.push(new RegExp(pattern, "u"));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(`${source}: invalid argPattern ${JSON.stringify(pattern)} in rule ${id}: ${message}`);
        }
      }
    }
    const compiled: CompiledRule = { id, argPatterns, action: rule.action };
    if (server !== undefined) compiled.server = server;
    if (tool !== undefined) compiled.tool = tool;
    if (reason !== undefined) compiled.reason = reason;
    rules.push(compiled);
  }
  return { defaultAction, secretAction, failClosed, recordMatchedArgs, rules };
}

export async function loadPolicyFile(path: string): Promise<CompiledPolicy> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") {
      throw new Error(`policy file not found: ${path}`);
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`policy file is not valid JSON: ${path}`);
  }
  return parsePolicy(raw, path);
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
