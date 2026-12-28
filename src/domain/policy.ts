export type Effect = 'allow' | 'deny' | 'confirm';
export type DecisionVia = 'rule' | 'default' | 'approval' | 'session-approval';

export interface ArgMatcher {
  regex?: string;
  contains?: string;
  equals?: string;
  glob?: string;
}

export interface Rule {
  id: string;
  effect: Effect;
  server?: string;
  tool?: string;
  arguments?: Record<string, ArgMatcher>;
  reason?: string;
}

export interface Approval {
  server: string;
  tool: string;
  expires?: string;
}

export interface Policy {
  version: 1;
  defaultEffect: Effect;
  rules: Rule[];
  approvals: Approval[];
}

export interface CallInput {
  server: string;
  tool: string;
  arguments?: unknown;
}

export interface Decision {
  effect: Effect;
  action: 'forward' | 'block';
  via: DecisionVia;
  ruleId?: string;
  reason?: string;
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

const MAX_PATTERN_LENGTH = 200;
const regexCache = new Map<string, RegExp>();
const globCache = new Map<string, RegExp>();

export function evaluatePolicy(
  policy: Policy,
  call: CallInput,
  options?: { sessionApprovals?: readonly Approval[]; now?: Date },
): Decision {
  const now = options?.now ?? new Date();
  for (const rule of policy.rules) {
    if (!ruleMatches(rule, call)) continue;
    return decide(rule.effect, rule, policy, call, options?.sessionApprovals ?? [], now);
  }
  return decide(
    policy.defaultEffect,
    undefined,
    policy,
    call,
    options?.sessionApprovals ?? [],
    now,
  );
}

export function assertPattern(pattern: string, where: string): void {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new PolicyError(`${where}: pattern is longer than ${MAX_PATTERN_LENGTH} characters`);
  }
  if (pattern.startsWith('regex:')) {
    compileRegex(pattern.slice('regex:'.length), where);
    return;
  }
  if (pattern.includes('*') || pattern.includes('?')) {
    globToRegExp(pattern);
  }
}

export function assertArgMatcher(matcher: ArgMatcher, where: string): void {
  const operators = [matcher.regex, matcher.contains, matcher.equals, matcher.glob].filter(
    (value) => value !== undefined,
  );
  if (operators.length === 0) {
    throw new PolicyError(`${where}: argument matcher needs regex, contains, equals, or glob`);
  }
  if (matcher.regex !== undefined) {
    if (matcher.regex.length > MAX_PATTERN_LENGTH) {
      throw new PolicyError(`${where}: regex is longer than ${MAX_PATTERN_LENGTH} characters`);
    }
    compileRegex(matcher.regex, where);
  }
  if (matcher.glob !== undefined) {
    if (matcher.glob.length > MAX_PATTERN_LENGTH) {
      throw new PolicyError(`${where}: glob is longer than ${MAX_PATTERN_LENGTH} characters`);
    }
    globToRegExp(matcher.glob);
  }
}

export function matchPattern(pattern: string | undefined, value: string): boolean {
  if (pattern === undefined || pattern === '*') return true;
  if (pattern.startsWith('regex:')) {
    return compileRegex(pattern.slice('regex:'.length), 'pattern').test(value);
  }
  if (pattern.includes('*') || pattern.includes('?')) {
    return globToRegExp(pattern).test(value);
  }
  return pattern === value;
}

export function matchableString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export function getPath(root: unknown, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = root;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function ruleMatches(rule: Rule, call: CallInput): boolean {
  if (!matchPattern(rule.server, call.server)) return false;
  if (!matchPattern(rule.tool, call.tool)) return false;
  if (!rule.arguments) return true;
  for (const [path, matcher] of Object.entries(rule.arguments)) {
    const raw = getPath(call.arguments, path);
    const text = matchableString(raw);
    if (text === undefined) return false;
    if (!argMatches(matcher, text)) return false;
  }
  return true;
}

function argMatches(matcher: ArgMatcher, text: string): boolean {
  if (matcher.equals !== undefined && text !== matcher.equals) return false;
  if (matcher.contains !== undefined && !text.includes(matcher.contains)) return false;
  if (matcher.glob !== undefined && !globToRegExp(matcher.glob).test(text)) return false;
  if (matcher.regex !== undefined && !compileRegex(matcher.regex, 'argument').test(text))
    return false;
  return true;
}

function decide(
  effect: Effect,
  rule: Rule | undefined,
  policy: Policy,
  call: CallInput,
  sessionApprovals: readonly Approval[],
  now: Date,
): Decision {
  const ruleId = rule?.id;
  const reason = rule?.reason;
  if (effect === 'confirm') {
    const session = sessionApprovals.some((approval) => approvalMatches(approval, call, now));
    if (session) {
      return decision(effect, 'forward', 'session-approval', ruleId, reason);
    }
    const approved = policy.approvals.some((approval) => approvalMatches(approval, call, now));
    if (approved) {
      return decision(effect, 'forward', 'approval', ruleId, reason);
    }
  }
  return decision(
    effect,
    effect === 'allow' ? 'forward' : 'block',
    rule ? 'rule' : 'default',
    ruleId,
    reason,
  );
}

function decision(
  effect: Effect,
  action: 'forward' | 'block',
  via: DecisionVia,
  ruleId: string | undefined,
  reason: string | undefined,
): Decision {
  const result: Decision = { effect, action, via };
  if (ruleId !== undefined) result.ruleId = ruleId;
  if (reason !== undefined) result.reason = reason;
  return result;
}

function approvalMatches(approval: Approval, call: CallInput, now: Date): boolean {
  if (approval.server !== call.server || approval.tool !== call.tool) return false;
  if (approval.expires === undefined) return true;
  const expires = Date.parse(approval.expires);
  if (Number.isNaN(expires)) return false;
  return expires > now.getTime();
}

function compileRegex(source: string, where: string): RegExp {
  const cached = regexCache.get(source);
  if (cached) return cached;
  try {
    const compiled = new RegExp(source);
    regexCache.set(source, compiled);
    return compiled;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PolicyError(`${where}: invalid regular expression /${source}/: ${message}`);
  }
}

function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached) return cached;
  let source = '^';
  for (const char of glob) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += escapeRegex(char);
  }
  source += '$';
  const compiled = new RegExp(source);
  globCache.set(glob, compiled);
  return compiled;
}

function escapeRegex(char: string): string {
  return /[\\^$+?.()|[\]{}]/.test(char) ? `\\${char}` : char;
}
