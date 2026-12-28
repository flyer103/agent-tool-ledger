import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  approvalSpecsFromEnv,
  main,
  parseApprovalSpecs,
  parseCommand,
  writeStarterPolicy,
} from '../src/cli.js';
import { loadPolicyFile } from '../src/infra/policy-file.js';
import { confirmOnTty, type TtyHandles } from '../src/infra/tty-confirm.js';
import { resolveConfirm } from '../src/proxy/confirm.js';

describe('cli parsing', () => {
  it('parses proxy, report, and init arguments', () => {
    const proxy = parseCommand([
      'proxy',
      '--name',
      'filesystem',
      '--policy',
      './agent-tool-ledger.yaml',
      '--ledger',
      '~/ledger.jsonl',
      '--redact-secrets',
      '--scan-arguments=false',
      '--approve',
      'filesystem/write_file',
      '--approve',
      'github/create_issue',
      '--confirm-timeout-ms',
      '1000',
      '--confirm-tty=false',
      '--',
      'npx',
      '-y',
      '@modelcontextprotocol/server-filesystem',
      '/tmp',
    ]);
    assert.equal(proxy.kind, 'proxy');
    if (proxy.kind !== 'proxy') return;
    assert.equal(proxy.name, 'filesystem');
    assert.equal(proxy.redactSecrets, true);
    assert.equal(proxy.scanArguments, false);
    assert.equal(proxy.confirmTty, false);
    assert.equal(proxy.confirmTimeoutMs, 1000);
    assert.deepEqual(proxy.approve, ['filesystem/write_file', 'github/create_issue']);
    assert.deepEqual(proxy.args, ['-y', '@modelcontextprotocol/server-filesystem', '/tmp']);
    assert.equal(proxy.command, 'npx');
    const defaults = parseCommand(['proxy', '--', 'server']);
    assert.equal(defaults.kind, 'proxy');
    if (defaults.kind === 'proxy') {
      assert.equal(defaults.confirmTty, false);
      assert.equal(defaults.scanArguments, true);
      assert.equal(defaults.redactSecrets, false);
    }

    const report = parseCommand([
      'report',
      '--since',
      '7d',
      '--server',
      'filesystem',
      '--format',
      'json',
    ]);
    assert.deepEqual(report.kind === 'report' ? report.format : '', 'json');
    const init = parseCommand(['init', '--out', 'policy.yaml', '--force']);
    assert.equal(init.kind, 'init');
    assert.equal(parseCommand(['--help']).kind, 'help');
    assert.equal(parseCommand(['--version']).kind, 'version');
    assert.equal(parseCommand(['proxy']).kind, 'error');
    assert.equal(parseCommand(['nope']).kind, 'error');
    assert.match(
      parseCommand(['proxy', '--confirm-timeout-ms', 'nope', '--', 'server']).kind === 'error'
        ? (
            parseCommand(['proxy', '--confirm-timeout-ms', 'nope', '--', 'server']) as {
              message: string;
            }
          ).message
        : '',
      /confirm-timeout-ms/,
    );
  });

  it('parses approval specs from flags and the environment', () => {
    assert.deepEqual(parseApprovalSpecs(['fs/write_file', 'github/search']), [
      { server: 'fs', tool: 'write_file' },
      { server: 'github', tool: 'search' },
    ]);
    assert.throws(() => parseApprovalSpecs(['noslash']), /server\/tool/);
    assert.deepEqual(approvalSpecsFromEnv({ AGENT_TOOL_LEDGER_APPROVE: ' fs/a , ,github/b ' }), [
      'fs/a',
      'github/b',
    ]);
  });

  it('writes a starter policy once unless --force is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'init-'));
    const target = writeStarterPolicy(join(dir, 'nested', 'agent-tool-ledger.yaml'), false);
    const policy = loadPolicyFile(target);
    assert.equal(policy.version, 1);
    assert.equal(policy.defaultEffect, 'allow');
    assert.throws(() => writeStarterPolicy(target, false), /overwrite/);
    writeStarterPolicy(target, true);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await main(['--version'], { stdout, stderr });
    assert.equal(code, 0);
    assert.match(stdout.read()?.toString('utf8') ?? '', /^0\.1\.0/);
  });
});

describe('confirmation flow', () => {
  it('reads yes, no, and timeout from a fake terminal and skips a disabled tty', async () => {
    const yes = await confirmOnTty('Allow? [y/N]', 1000, () => pair('y\n'));
    assert.equal(yes, 'yes');
    const no = await confirmOnTty('Allow? [y/N]', 1000, () => pair('\n'));
    assert.equal(no, 'no');
    const declined = await confirmOnTty('Allow? [y/N]', 1000, () => pair('n\n'));
    assert.equal(declined, 'no');
    const timedOut = await confirmOnTty('Allow? [y/N]', 20, () => pair());
    assert.equal(timedOut, 'timeout');
    assert.equal(await confirmOnTty('Allow?', 20, () => null), 'unavailable');

    const decision = {
      effect: 'confirm' as const,
      action: 'block' as const,
      via: 'rule' as const,
      ruleId: 'c',
    };
    const approved = await resolveConfirm(decision, {
      prompt: 'Allow?',
      timeoutMs: 1000,
      ttyEnabled: true,
      openTty: () => pair('yes\n'),
    });
    assert.equal(approved.action, 'forward');
    assert.equal(approved.via, 'tty');
    const headless = await resolveConfirm(decision, {
      prompt: 'Allow?',
      timeoutMs: 1000,
      ttyEnabled: false,
    });
    assert.equal(headless.confirmResolution, 'disabled');
    assert.equal(headless.action, 'block');
    const already = await resolveConfirm(
      { effect: 'confirm', action: 'forward', via: 'approval', ruleId: 'c' },
      { prompt: 'Allow?', timeoutMs: 1000, ttyEnabled: false },
    );
    assert.equal(already.confirmResolution, 'approved');
  });
});

function pair(line?: string): TtyHandles {
  const input = new PassThrough();
  const output = new PassThrough();
  if (line !== undefined) input.write(line);
  return {
    input,
    output,
    close() {
      input.end();
      output.end();
    },
  };
}
