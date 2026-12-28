import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  type Approval,
  type ArgMatcher,
  assertArgMatcher,
  assertPattern,
  type Effect,
  type Policy,
  PolicyError,
  type Rule,
} from '../domain/policy.js';

const MAX_POLICY_BYTES = 1_000_000;
const EFFECTS = new Set<Effect>(['allow', 'deny', 'confirm']);
const TOP_LEVEL = new Set(['version', 'default', 'rules', 'approvals']);
const RULE_KEYS = new Set(['id', 'effect', 'server', 'tool', 'arguments', 'reason']);
const MATCHER_KEYS = new Set(['regex', 'contains', 'equals', 'glob']);
const APPROVAL_KEYS = new Set(['server', 'tool', 'expires']);

export function loadPolicyFile(filePath: string): Policy {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PolicyError(`cannot read policy ${filePath}: ${message}`);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) {
    throw new PolicyError(`policy ${filePath} is larger than ${MAX_POLICY_BYTES} bytes`);
  }
  return parsePolicy(text, filePath);
}

export function parsePolicy(text: string, filename = 'policy'): Policy {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PolicyError(`${filename}: invalid YAML: ${message}`);
  }
  if (!isObject(doc)) {
    throw new PolicyError(`${filename}: policy must be a YAML mapping`);
  }
  rejectUnknown(doc, TOP_LEVEL, filename);

  if (doc.version !== 1 && doc.version !== '1') {
    throw new PolicyError(`${filename}: version must be 1`);
  }

  const defaultEffect =
    doc.default === undefined ? 'allow' : parseEffect(doc.default, `${filename}.default`);
  const rules = doc.rules === undefined ? [] : parseRules(doc.rules, filename);
  const approvals = doc.approvals === undefined ? [] : parseApprovals(doc.approvals, filename);

  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) {
      throw new PolicyError(`${filename}: duplicate rule id "${rule.id}"`);
    }
    ids.add(rule.id);
  }

  return { version: 1, defaultEffect, rules, approvals };
}

function parseRules(value: unknown, filename: string): Rule[] {
  if (!Array.isArray(value)) {
    throw new PolicyError(`${filename}: rules must be a list`);
  }
  return value.map((entry, index) => parseRule(entry, `${filename}.rules[${index}]`, index));
}

function parseRule(value: unknown, where: string, index: number): Rule {
  if (!isObject(value)) throw new PolicyError(`${where}: rule must be a mapping`);
  rejectUnknown(value, RULE_KEYS, where);
  const effect = parseEffect(value.effect, `${where}.effect`);
  const id =
    value.id === undefined ? `rule-${index + 1}` : parseNonEmptyString(value.id, `${where}.id`);
  const rule: Rule = { id, effect };
  if (value.server !== undefined) {
    rule.server = parseNonEmptyString(value.server, `${where}.server`);
    assertPattern(rule.server, `${where}.server`);
  }
  if (value.tool !== undefined) {
    rule.tool = parseNonEmptyString(value.tool, `${where}.tool`);
    assertPattern(rule.tool, `${where}.tool`);
  }
  if (value.reason !== undefined) {
    rule.reason = parseNonEmptyString(value.reason, `${where}.reason`);
  }
  if (value.arguments !== undefined) {
    rule.arguments = parseArguments(value.arguments, `${where}.arguments`);
  }
  return rule;
}

function parseArguments(value: unknown, where: string): Record<string, ArgMatcher> {
  if (!isObject(value)) throw new PolicyError(`${where}: arguments must be a mapping`);
  const result: Record<string, ArgMatcher> = {};
  for (const [path, matcherValue] of Object.entries(value)) {
    if (path.length === 0) throw new PolicyError(`${where}: argument path must not be empty`);
    if (!isObject(matcherValue)) {
      throw new PolicyError(
        `${where}.${path}: argument matcher must be a mapping with regex, contains, equals, or glob`,
      );
    }
    rejectUnknown(matcherValue, MATCHER_KEYS, `${where}.${path}`);
    const matcher: ArgMatcher = {};
    if (matcherValue.regex !== undefined) {
      matcher.regex = parseNonEmptyString(matcherValue.regex, `${where}.${path}.regex`);
    }
    if (matcherValue.contains !== undefined) {
      matcher.contains = parseNonEmptyString(matcherValue.contains, `${where}.${path}.contains`);
    }
    if (matcherValue.equals !== undefined) {
      matcher.equals = parseNonEmptyString(matcherValue.equals, `${where}.${path}.equals`);
    }
    if (matcherValue.glob !== undefined) {
      matcher.glob = parseNonEmptyString(matcherValue.glob, `${where}.${path}.glob`);
    }
    assertArgMatcher(matcher, `${where}.${path}`);
    result[path] = matcher;
  }
  return result;
}

function parseApprovals(value: unknown, filename: string): Approval[] {
  if (!Array.isArray(value)) throw new PolicyError(`${filename}: approvals must be a list`);
  return value.map((entry, index) => {
    const where = `${filename}.approvals[${index}]`;
    if (!isObject(entry)) throw new PolicyError(`${where}: approval must be a mapping`);
    rejectUnknown(entry, APPROVAL_KEYS, where);
    const approval: Approval = {
      server: parseNonEmptyString(entry.server, `${where}.server`),
      tool: parseNonEmptyString(entry.tool, `${where}.tool`),
    };
    if (entry.expires !== undefined) {
      const expires = parseNonEmptyString(entry.expires, `${where}.expires`);
      if (Number.isNaN(Date.parse(expires))) {
        throw new PolicyError(`${where}.expires: invalid timestamp`);
      }
      approval.expires = expires;
    }
    return approval;
  });
}

function parseEffect(value: unknown, where: string): Effect {
  if (typeof value !== 'string' || !EFFECTS.has(value as Effect)) {
    throw new PolicyError(`${where}: effect must be allow, deny, or confirm`);
  }
  return value as Effect;
}

function parseNonEmptyString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PolicyError(`${where}: expected a non-empty string`);
  }
  return value;
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new PolicyError(`${where}: unknown key "${key}"`);
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
