import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(root, 'dist/cli.js');
const mock = resolve(root, 'test/fixtures/mock-mcp-server.mjs');

const SECRETS = [
  'AKIAIOSFODNN7EXAMPLE',
  'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
  'sk-ant-abcdefghijklmnopqrstuvwxyz',
  'xai-abcdefghijklmnopqrstuvwxyz123456',
  'abcdefghijklmnopqrstuvwxyz0123456789ABCD',
  'correcthorsebatterystaple',
  'Bearer abcdefghijklmnop',
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  '-----BEGIN PRIVATE KEY-----',
];

const POLICY = `version: 1
default: allow
rules:
  - id: deny-danger
    effect: deny
    tool: danger
    reason: dangerous tool
  - id: confirm-ship
    effect: confirm
    tool: ship_it
    reason: needs a human
`;

describe('proxy end to end', () => {
  it('audits list and calls, blocks deny and confirm, and redacts secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atl-e2e-'));
    const policyPath = join(dir, 'policy.yaml');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const seenPath = join(dir, 'seen.txt');
    writeFileSync(policyPath, POLICY);
    const proxy = startProxy(
      dir,
      [
        '--name',
        'mock',
        '--policy',
        policyPath,
        '--ledger',
        ledgerPath,
        '--redact-secrets',
        '--confirm-tty=false',
      ],
      { MOCK_SEEN_FILE: seenPath, MOCK_FRAMING: 'ndjson' },
    );
    const client = new NdjsonClient(proxy);

    try {
      client.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        },
      });
      const initialized = await client.next();
      assert.equal(initialized.result?.serverInfo?.name, 'mock');

      client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      client.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const listed = await client.next();
      assert.equal(listed.result?.tools?.length, 6);

      client.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo', arguments: { text: 'hi' } },
      });
      const echoed = await client.next();
      assert.equal(echoed.result?.content?.[0]?.text, 'hi');

      client.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'danger', arguments: { note: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' } },
      });
      const denied = await client.next();
      assert.equal(denied.result?.isError, true);
      assert.match(denied.result?.content?.[0]?.text ?? '', /deny-danger/);
      assert.match(denied.result?.content?.[0]?.text ?? '', /upstream server/);

      client.send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'leak', arguments: {} },
      });
      const leaked = await client.next();
      const leakedText = leaked.result?.content?.[0]?.text ?? '';
      assert.match(leakedText, /\[REDACTED:aws_access_key_id\]/);
      assert.match(leakedText, /\[REDACTED:github_token\]/);
      assert.match(leakedText, /\[REDACTED:private_key\]/);
      for (const secret of SECRETS) assert.equal(leakedText.includes(secret), false, secret);

      client.send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'ship_it', arguments: {} },
      });
      const confirmed = await client.next();
      assert.equal(confirmed.result?.isError, true);
      assert.match(confirmed.result?.content?.[0]?.text ?? '', /confirm-ship/);
      assert.match(confirmed.result?.content?.[0]?.text ?? '', /--approve mock\/ship_it/);

      for (const line of client.seen) {
        JSON.parse(line);
        assert.equal(line.includes('[agent-tool-ledger]'), false);
        for (const secret of SECRETS) assert.equal(line.includes(secret), false, secret);
      }
      for (const secret of SECRETS) assert.equal(client.stderr.includes(secret), false, secret);
      assert.match(client.stderr, /\[agent-tool-ledger\]/);

      const code = await stop(proxy);
      assert.equal(code, 0);
      const seen = readFileSync(seenPath, 'utf8');
      assert.match(seen, /echo/);
      assert.match(seen, /leak/);
      assert.doesNotMatch(seen, /danger/);
      assert.doesNotMatch(seen, /ship_it/);

      const ledgerText = readFileSync(ledgerPath, 'utf8');
      for (const secret of SECRETS) assert.equal(ledgerText.includes(secret), false, secret);
      const records = ledgerText
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              tool?: string;
              effect?: string;
              outcome?: string;
              suspectedLeaks?: Array<{ type: string; location: string }>;
              redacted?: boolean;
              latencyMs?: number;
            },
        );
      const calls = records.filter((record) => record.type === 'tool_call');
      assert.equal(calls.length, 4);
      const danger = calls.find((record) => record.tool === 'danger');
      assert.equal(danger?.effect, 'deny');
      assert.equal(danger?.outcome, 'blocked');
      assert.equal(danger?.latencyMs, undefined);
      assert.equal(
        danger?.suspectedLeaks?.some(
          (leak) => leak.type === 'github_token' && leak.location === 'arguments',
        ),
        true,
      );
      const leak = calls.find((record) => record.tool === 'leak');
      assert.equal(leak?.redacted, true);
      assert.equal(
        leak?.suspectedLeaks?.some(
          (entry) => entry.type === 'aws_access_key_id' && entry.location === 'result',
        ),
        true,
      );
      assert.equal(typeof leak?.latencyMs, 'number');

      const report = spawn(
        process.execPath,
        [cli, 'report', '--ledger', ledgerPath, '--format', 'json'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const json = JSON.parse(await readAll(report.stdout));
      assert.equal(json.calls.total, 4);
      assert.equal(json.calls.allow, 2);
      assert.equal(json.calls.deny, 1);
      assert.equal(json.calls.confirm, 1);
      assert.equal(json.calls.forwarded, 2);
      assert.equal(json.calls.blocked, 2);
      const verbose = json.budget[0].tools.find(
        (tool: { name: string }) => tool.name === 'verbose_unused',
      );
      const quiet = json.budget[0].tools.find(
        (tool: { name: string }) => tool.name === 'quiet_unused',
      );
      const echo = json.budget[0].tools.find((tool: { name: string }) => tool.name === 'echo');
      assert.equal(verbose.verbose, true);
      assert.equal(verbose.unused, true);
      assert.equal(quiet.unused, true);
      assert.equal(quiet.verbose, false);
      assert.equal(echo.unused, false);

      const textReport = spawn(
        process.execPath,
        [cli, 'report', '--ledger', ledgerPath, '--since', '7d'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const text = await readAll(textReport.stdout);
      assert.match(text, /MCP context budget/);
      assert.match(text, /verbose_unused/);
      assert.match(text, /effects: allow 2, deny 1, confirm 1/);
      for (const secret of SECRETS) assert.equal(text.includes(secret), false, secret);
    } finally {
      if (proxy.exitCode === null) proxy.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards a confirmed tool when --approve is set and keeps plaintext out of the ledger when redaction is off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atl-e2e-approve-'));
    const policyPath = join(dir, 'policy.yaml');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const seenPath = join(dir, 'seen.txt');
    writeFileSync(policyPath, POLICY);
    const proxy = startProxy(
      dir,
      [
        '--name',
        'mock',
        '--policy',
        policyPath,
        '--ledger',
        ledgerPath,
        '--confirm-tty=false',
        '--approve',
        'mock/ship_it',
      ],
      { MOCK_SEEN_FILE: seenPath },
    );
    const client = new NdjsonClient(proxy);
    try {
      client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await client.next();
      client.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ship_it', arguments: {} },
      });
      const shipped = await client.next();
      assert.equal(shipped.result?.content?.[0]?.text, 'shipped');
      client.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'leak', arguments: {} },
      });
      const leaked = await client.next();
      assert.match(leaked.result?.content?.[0]?.text ?? '', /AKIAIOSFODNN7EXAMPLE/);
      assert.equal(await stop(proxy), 0);
      const seen = readFileSync(seenPath, 'utf8');
      assert.match(seen, /ship_it/);
      assert.match(seen, /leak/);
      const ledgerText = readFileSync(ledgerPath, 'utf8');
      for (const secret of SECRETS) assert.equal(ledgerText.includes(secret), false, secret);
      assert.match(ledgerText, /aws_access_key_id/);
      assert.match(ledgerText, /"redacted":false/);
    } finally {
      if (proxy.exitCode === null) proxy.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves Content-Length framing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atl-e2e-cl-'));
    const ledgerPath = join(dir, 'ledger.jsonl');
    const proxy = startProxy(
      dir,
      ['--name', 'mock', '--ledger', ledgerPath, '--confirm-tty=false'],
      {
        MOCK_FRAMING: 'content-length',
      },
    );
    try {
      const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
      proxy.stdin.write(encodeContentLength(init));
      const initialized = await readContentLength(proxy);
      assert.equal(initialized.result?.serverInfo?.name, 'mock');
      proxy.stdin.write(
        encodeContentLength({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'echo', arguments: { text: 'framed' } },
        }),
      );
      const echoed = await readContentLength(proxy);
      assert.equal(echoed.result?.content?.[0]?.text, 'framed');
      assert.equal(await stop(proxy), 0);
    } finally {
      if (proxy.exitCode === null) proxy.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails cleanly when the server command does not exist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atl-e2e-missing-'));
    const proxy = startProxy(
      dir,
      ['--name', 'missing', '--ledger', join(dir, 'ledger.jsonl'), '--confirm-tty=false'],
      {},
      'agent-tool-ledger-missing-binary',
    );
    try {
      const stderr = await readAll(proxy.stderr);
      const code = await stop(proxy);
      assert.equal(code, 1);
      assert.match(stderr, /failed to start/);
    } finally {
      if (proxy.exitCode === null) proxy.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function startProxy(
  dir: string,
  args: string[],
  env: Record<string, string>,
  command = process.execPath,
  commandArgs: string[] = [mock],
): ChildProcessWithoutNullStreams {
  if (command !== process.execPath) commandArgs = [];
  return spawn(process.execPath, [cli, 'proxy', ...args, '--', command, ...commandArgs], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

class NdjsonClient {
  readonly seen: string[] = [];
  stderr = '';
  private readonly pending: string[] = [];
  private waiters: Array<(line: string) => void> = [];

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    const rl = createInterface({ input: this.child.stdout });
    rl.on('line', (line) => {
      if (line.trim() === '') return;
      this.seen.push(line);
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.pending.push(line);
    });
  }

  send(message: unknown): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async next(): Promise<Rpc> {
    const line =
      this.pending.shift() ??
      (await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout\n${this.stderr}`)), 5000);
        this.waiters.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      }));
    return JSON.parse(line) as Rpc;
  }
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  child.stdin.end();
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(child.exitCode);
    }, 3000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function encodeContentLength(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

function readContentLength(child: ChildProcessWithoutNullStreams): Promise<Rpc> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('content-length timeout')), 5000);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const match = /content-length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString('utf8'));
      if (!match?.[1]) return;
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve(JSON.parse(buffer.subarray(start, start + length).toString('utf8')) as Rpc);
    };
    child.stdout.on('data', onData);
  });
}

interface Rpc {
  result?: {
    isError?: boolean;
    serverInfo?: { name?: string };
    tools?: unknown[];
    content?: Array<{ text?: string }>;
  };
}
