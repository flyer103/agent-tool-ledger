import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluatePolicy, type Policy, PolicyError } from '../src/domain/policy.js';
import { parsePolicy } from '../src/infra/policy-file.js';
import { EXAMPLE_RULES, renderStarterPolicy } from '../src/init/template.js';
import { formatBlockMessage } from '../src/mcp/messages.js';

const base = (overrides: Partial<Policy> = {}): Policy => ({
  version: 1,
  defaultEffect: 'allow',
  rules: [],
  approvals: [],
  ...overrides,
});

describe('policy matching', () => {
  it('allows when no rule matches and the default is allow', () => {
    const decision = evaluatePolicy(base(), { server: 'local', tool: 'read_file' });
    assert.equal(decision.effect, 'allow');
    assert.equal(decision.action, 'forward');
    assert.equal(decision.via, 'default');
  });

  it('uses the default effect when nothing matches', () => {
    const decision = evaluatePolicy(base({ defaultEffect: 'deny' }), {
      server: 'local',
      tool: 'read_file',
    });
    assert.deepEqual(decision, { effect: 'deny', action: 'block', via: 'default' });
  });

  it('matches exact, glob, and regex tool names', () => {
    const policy = base({
      rules: [
        { id: 'exact', effect: 'deny', tool: 'shell' },
        { id: 'glob', effect: 'confirm', tool: 'write_*' },
        { id: 'regex', effect: 'deny', tool: 'regex:^delete_' },
      ],
    });
    assert.equal(evaluatePolicy(policy, { server: 's', tool: 'shell' }).ruleId, 'exact');
    assert.equal(evaluatePolicy(policy, { server: 's', tool: 'write_file' }).effect, 'confirm');
    assert.equal(evaluatePolicy(policy, { server: 's', tool: 'write' }).effect, 'allow');
    assert.equal(evaluatePolicy(policy, { server: 's', tool: 'delete_file' }).ruleId, 'regex');
  });

  it('does not match a rule for a different server', () => {
    const policy = base({
      defaultEffect: 'deny',
      rules: [{ id: 'github-only', effect: 'allow', server: 'github', tool: 'search' }],
    });
    const decision = evaluatePolicy(policy, { server: 'local', tool: 'search' });
    assert.equal(decision.effect, 'deny');
    assert.equal(decision.via, 'default');
  });

  it('lets the first matching rule win', () => {
    const policy = base({
      rules: [
        { id: 'first', effect: 'allow', tool: 'shell' },
        { id: 'second', effect: 'deny', tool: 'shell' },
      ],
    });
    assert.equal(evaluatePolicy(policy, { server: 's', tool: 'shell' }).ruleId, 'first');
  });

  it('requires every argument matcher to match', () => {
    const policy = base({
      rules: [
        {
          id: 'rm',
          effect: 'deny',
          tool: '*',
          arguments: {
            command: { regex: 'rm\\s+-rf' },
            path: { contains: '/etc' },
          },
        },
      ],
    });
    const blocked = evaluatePolicy(policy, {
      server: 's',
      tool: 'shell',
      arguments: { command: 'rm -rf /', path: '/etc/passwd' },
    });
    assert.equal(blocked.ruleId, 'rm');
    const missed = evaluatePolicy(policy, {
      server: 's',
      tool: 'shell',
      arguments: { command: 'rm -rf /', path: '/tmp' },
    });
    assert.equal(missed.via, 'default');
    const nested = evaluatePolicy(
      base({
        rules: [
          {
            id: 'nested',
            effect: 'deny',
            arguments: { 'options.flag': { equals: '--force' } },
          },
        ],
      }),
      { server: 's', tool: 'run', arguments: { options: { flag: '--force' } } },
    );
    assert.equal(nested.ruleId, 'nested');
  });

  it('lets a session or policy approval satisfy confirm without overriding deny', () => {
    const policy = base({
      rules: [
        { id: 'deny-shell', effect: 'deny', tool: 'shell' },
        { id: 'confirm-write', effect: 'confirm', tool: 'write_file' },
      ],
      approvals: [{ server: 'fs', tool: 'write_file', expires: '2099-01-01T00:00:00.000Z' }],
    });
    const now = new Date('2026-06-01T00:00:00.000Z');
    const approved = evaluatePolicy(policy, { server: 'fs', tool: 'write_file' }, { now });
    assert.equal(approved.effect, 'confirm');
    assert.equal(approved.action, 'forward');
    assert.equal(approved.via, 'approval');

    const denied = evaluatePolicy(
      policy,
      { server: 'fs', tool: 'shell' },
      { now, sessionApprovals: [{ server: 'fs', tool: 'shell' }] },
    );
    assert.equal(denied.effect, 'deny');
    assert.equal(denied.action, 'block');

    const session = evaluatePolicy(
      base({ rules: [{ id: 'confirm-write', effect: 'confirm', tool: 'write_file' }] }),
      { server: 'fs', tool: 'write_file' },
      { sessionApprovals: [{ server: 'fs', tool: 'write_file' }] },
    );
    assert.equal(session.via, 'session-approval');
    assert.equal(session.action, 'forward');
  });

  it('ignores expired approvals and literal asterisks', () => {
    const policy = base({
      defaultEffect: 'confirm',
      approvals: [
        { server: 'fs', tool: 'write_file', expires: '2020-01-01T00:00:00.000Z' },
        { server: '*', tool: 'write_file' },
      ],
    });
    const decision = evaluatePolicy(
      policy,
      { server: 'fs', tool: 'write_file' },
      { now: new Date('2026-01-01T00:00:00.000Z') },
    );
    assert.equal(decision.action, 'block');
    assert.equal(decision.via, 'default');
  });
});

describe('policy file', () => {
  it('parses a minimal policy and the starter examples', () => {
    const parsed = parsePolicy('version: 1\ndefault: allow\nrules: []\n');
    assert.equal(parsed.defaultEffect, 'allow');
    assert.equal(parsed.rules.length, 0);
    const examples = parsePolicy(`version: 1\ndefault: allow\nrules:\n${EXAMPLE_RULES}\n`);
    assert.equal(examples.rules.length, 3);
    assert.equal(examples.rules[0]?.effect, 'deny');
    const starter = parsePolicy(renderStarterPolicy());
    assert.equal(starter.defaultEffect, 'allow');
    assert.equal(starter.rules.length, 0);
  });

  it('rejects invalid regex, unknown keys, duplicate ids, and bad versions', () => {
    assert.throws(
      () => parsePolicy('version: 1\nrules:\n  - id: bad\n    effect: deny\n    tool: "regex:("\n'),
      PolicyError,
    );
    assert.throws(() => parsePolicy('version: 1\nextra: true\n'), PolicyError);
    assert.throws(
      () =>
        parsePolicy(
          'version: 1\nrules:\n  - id: same\n    effect: deny\n  - id: same\n    effect: allow\n',
        ),
      PolicyError,
    );
    assert.throws(() => parsePolicy('version: 2\n'), PolicyError);
    assert.throws(
      () =>
        parsePolicy(
          'version: 1\nrules:\n  - id: empty\n    effect: deny\n    arguments:\n      command: {}\n',
        ),
      PolicyError,
    );
  });
});

describe('block messages', () => {
  it('names the deny rule and says approvals cannot override it', () => {
    const text = formatBlockMessage({
      server: 'fs',
      tool: 'shell',
      effect: 'deny',
      ruleId: 'deny-shell',
      reason: 'no shell',
      via: 'rule',
      timeoutMs: 30000,
    });
    assert.match(text, /deny-shell/);
    assert.match(text, /do not override a deny rule/i);
    assert.doesNotMatch(text, /--approve/);
  });

  it('tells a headless confirm how to approve the exact tool', () => {
    const text = formatBlockMessage({
      server: 'fs',
      tool: 'write_file',
      effect: 'confirm',
      ruleId: 'confirm-writes',
      via: 'rule',
      timeoutMs: 30000,
      confirmResolution: 'unavailable',
    });
    assert.match(text, /--approve fs\/write_file/);
    assert.match(text, /AGENT_TOOL_LEDGER_APPROVE=fs\/write_file/);
    assert.match(text, /approvals:/);
    assert.match(text, /stdin is the MCP transport/);
  });
});
