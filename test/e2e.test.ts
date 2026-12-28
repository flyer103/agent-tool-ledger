import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const GITHUB = `ghp_${"a".repeat(32)}9f2a`;
const AWS = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

const MOCK_SERVER = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const callsFile = process.env.MOCK_CALLS_FILE;
const github = process.env.MOCK_GITHUB_TOKEN;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}

const bloated = "B".repeat(2200);

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "mock", version: "0.0.1" },
    });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    reply(msg.id, {
      tools: [
        { name: "used_tool", description: "A small tool that gets called", inputSchema: { type: "object" } },
        { name: "unused_tool", description: "Declared but never called", inputSchema: { type: "object" } },
        { name: "bloated_tool", description: bloated, inputSchema: { type: "object" } },
        { name: "secret_tool", description: "Returns a credential", inputSchema: { type: "object" } },
        { name: "warn_tool", description: "Forwarded with a warning", inputSchema: { type: "object" } },
        { name: "error_tool", description: "Returns a tool error", inputSchema: { type: "object" } },
        { name: "dangerous_tool", description: "Blocked by policy", inputSchema: { type: "object" } },
        { name: "dup_a", description: "duplicate description for budget tests", inputSchema: { type: "object" } },
        { name: "dup_b", description: "duplicate description for budget tests", inputSchema: { type: "object" } },
      ],
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name ?? "";
    if (callsFile) appendFileSync(callsFile, name + "\\n");
    if (name === "secret_tool") {
      reply(msg.id, { content: [{ type: "text", text: "token=" + github }], isError: false });
      return;
    }
    if (name === "error_tool") {
      reply(msg.id, { content: [{ type: "text", text: "upstream failed" }], isError: true });
      return;
    }
    reply(msg.id, { content: [{ type: "text", text: "ok:" + name }], isError: false });
    return;
  }
  if (msg.id !== undefined) reply(msg.id, {});
});

rl.on("close", () => process.exit(0));
`;

class RpcClient {
  private buffer = "";
  private readonly waiters: Array<(msg: Record<string, unknown>) => void> = [];
  readonly lines: string[] = [];

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (line.trim().length > 0) {
          this.lines.push(line);
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const waiter = this.waiters.shift();
          if (waiter) waiter(parsed);
        }
        idx = this.buffer.indexOf("\n");
      }
    });
  }

  request(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for id ${String(message.id)}`)), 8000);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    });
  }

  notify(message: Record<string, unknown>): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }
}

function spawnCli(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, [cli, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
}

function collect(child: ChildProcess): { stderr: () => string; done: Promise<number | null> } {
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
  });
  return { stderr: () => stderr, done };
}

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function exerciseSession(opts: {
  dir: string;
  ledger: string;
  policy: string;
  callsFile: string;
  redact: boolean;
}): Promise<{ stdoutLines: string[]; stderr: string }> {
  const mockPath = join(opts.dir, "mock-mcp-server.mjs");
  const args = [
    "wrap",
    "--name",
    "mock",
    "--policy",
    opts.policy,
    "--ledger",
    opts.ledger,
    ...(opts.redact ? ["--redact-secrets"] : []),
    "--",
    process.execPath,
    mockPath,
  ];
  const child = spawnCli(args, {
    ...process.env,
    MOCK_CALLS_FILE: opts.callsFile,
    MOCK_GITHUB_TOKEN: GITHUB,
  });
  const captured = collect(child);
  const rpc = new RpcClient(child);

  const init = await rpc.request({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0.0.1" },
    },
  });
  assert.equal(init.id, 1);
  const initResult = init.result as { protocolVersion: string; serverInfo: { name: string } };
  assert.equal(initResult.protocolVersion, "2024-11-05");
  assert.equal(initResult.serverInfo.name, "mock");

  rpc.notify({ jsonrpc: "2.0", method: "notifications/initialized" });

  const listed = await rpc.request({ jsonrpc: "2.0", id: "list-1", method: "tools/list", params: {} });
  assert.equal(listed.id, "list-1");
  const tools = (listed.result as { tools: Array<{ name: string }> }).tools;
  assert.ok(tools.some((tool) => tool.name === "unused_tool"));
  assert.ok(tools.some((tool) => tool.name === "bloated_tool"));
  assert.ok(tools.some((tool) => tool.name === "used_tool"));

  const allowed = await rpc.request({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "used_tool", arguments: { aws: AWS, note: "safe" } },
  });
  assert.equal((allowed.result as { isError?: boolean }).isError, false);
  assert.match(JSON.stringify(allowed.result), /ok:used_tool/);

  const denied = await rpc.request({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "dangerous_tool", arguments: { path: "/tmp/x" } },
  });
  const deniedResult = denied.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(denied.id, 3);
  assert.equal(deniedResult.isError, true);
  assert.match(deniedResult.content[0]?.text ?? "", /Blocked by agent-tool-ledger policy \(block-dangerous\)/);

  if (!opts.redact) {
    const warned = await rpc.request({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "warn_tool", arguments: {} },
    });
    assert.match(JSON.stringify(warned.result), /ok:warn_tool/);

    const errored = await rpc.request({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "error_tool", arguments: {} },
    });
    assert.equal((errored.result as { isError: boolean }).isError, true);
  }

  const secret = await rpc.request({
    jsonrpc: "2.0",
    id: opts.redact ? 4 : 6,
    method: "tools/call",
    params: { name: "secret_tool", arguments: {} },
  });
  const secretText = JSON.stringify(secret.result);
  if (opts.redact) {
    assert.equal(secretText.includes(GITHUB), false);
    assert.match(secretText, /\[REDACTED:github_token\]/);
  } else {
    assert.equal(secretText.includes(GITHUB), true);
  }

  child.stdin?.end();
  const code = await Promise.race([
    captured.done,
    new Promise<number>((_, reject) => setTimeout(() => reject(new Error("wrap did not exit")), 8000)),
  ]);
  assert.equal(code, 0, captured.stderr());

  for (const line of rpc.lines) {
    const parsed = JSON.parse(line) as { jsonrpc?: string };
    assert.equal(parsed.jsonrpc, "2.0");
    assert.equal(line.includes("agent-tool-ledger:"), false);
  }
  assert.equal(rpc.lines.join("\n").includes("agent-tool-ledger:"), false);

  return { stdoutLines: rpc.lines, stderr: captured.stderr() };
}

test("e2e wrap proxies a real stdio MCP server and report reads the ledger", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-e2e-"));
  const ledger = join(dir, "ledger.jsonl");
  const policy = join(dir, "policy.json");
  const callsFile = join(dir, "calls.txt");
  const mockPath = join(dir, "mock-mcp-server.mjs");
  await writeFile(mockPath, MOCK_SERVER, "utf8");
  await writeFile(callsFile, "", "utf8");
  await writeFile(
    policy,
    `${JSON.stringify(
      {
        defaultAction: "allow",
        rules: [
          { id: "block-dangerous", tool: "dangerous_tool", action: "deny", reason: "destructive" },
          { id: "warn-warn-tool", tool: "warn_tool", action: "warn", reason: "noisy" },
        ],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const first = await exerciseSession({ dir, ledger, policy, callsFile, redact: false });
  assert.match(first.stderr, /deny dangerous_tool/);
  assert.match(first.stderr, /secret github_token/);

  const second = await exerciseSession({ dir, ledger, policy, callsFile, redact: true });
  assert.equal(second.stdoutLines.join("\n").includes(GITHUB), false);

  const calls = (await readFile(callsFile, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(calls.includes("dangerous_tool"), false);
  assert.ok(calls.includes("used_tool"));
  assert.ok(calls.includes("secret_tool"));
  assert.ok(calls.includes("warn_tool"));
  assert.ok(calls.includes("error_tool"));

  const ledgerText = await readFile(ledger, "utf8");
  assert.equal(ledgerText.includes(GITHUB), false);
  assert.equal(ledgerText.includes(AWS), false);
  assert.match(ledgerText, /"type":"session_start"/);
  assert.match(ledgerText, /"type":"tools_catalog"/);
  assert.match(ledgerText, /"type":"tool_call"/);
  assert.match(ledgerText, /"type":"session_end"/);
  assert.match(ledgerText, /ghp_\*\*\*\*9f2a/);
  assert.match(ledgerText, /AKIA\*\*\*\*MPLE/);
  assert.match(ledgerText, /"decision":"deny"/);
  assert.match(ledgerText, /"redacted":true/);

  const records = ledgerText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; tools?: Array<{ name: string; estTokens: number }>; duplicates?: unknown[] });
  const catalog = records.find((record) => record.type === "tools_catalog");
  assert.ok(catalog?.tools?.some((tool) => tool.name === "unused_tool"));
  assert.ok(catalog?.tools?.some((tool) => tool.name === "bloated_tool" && tool.estTokens > 500));
  assert.ok((catalog?.duplicates?.length ?? 0) > 0);

  const textReport = await runCli(["report", "--ledger", ledger]);
  assert.equal(textReport.code, 0, textReport.stderr);
  assert.match(textReport.stdout, /Call Summary/);
  assert.match(textReport.stdout, /Secret Leak Findings/);
  assert.match(textReport.stdout, /Context Budget/);
  assert.match(textReport.stdout, /denied/);
  assert.match(textReport.stdout, /bloated_tool/);
  assert.match(textReport.stdout, /unused_tool/);
  assert.match(textReport.stdout, /p50/);
  assert.match(textReport.stdout, /p95/);
  assert.match(textReport.stdout, /ghp_\*\*\*\*9f2a/);

  const jsonReport = await runCli(["report", "--ledger", ledger, "--json"]);
  assert.equal(jsonReport.code, 0, jsonReport.stderr);
  const report = JSON.parse(jsonReport.stdout) as {
    summary: { total: number; denied: number; errors: number; warned: number; latencyMs: { p50: number | null; p95: number | null } };
    secrets: Array<{ ruleId: string; preview: string; redacted: boolean; direction: string }>;
    context: Array<{ server: string; toolCount: number; bloated: Array<{ name: string }>; unused: Array<{ name: string }>; reclaimableTokens: number }>;
  };
  assert.ok(report.summary.total >= 6);
  assert.ok(report.summary.denied >= 1);
  assert.ok(report.summary.errors >= 1);
  assert.ok(report.summary.warned >= 1);
  assert.equal(typeof report.summary.latencyMs.p50, "number");
  assert.equal(typeof report.summary.latencyMs.p95, "number");
  assert.ok(report.secrets.some((finding) => finding.ruleId === "github_token" && finding.preview === "ghp_****9f2a"));
  assert.ok(report.secrets.some((finding) => finding.ruleId === "aws_access_key_id" && finding.direction === "arg"));
  assert.ok(report.secrets.some((finding) => finding.redacted));
  assert.ok(report.secrets.some((finding) => finding.ruleId === "github_token" && !finding.redacted));
  const context = report.context.find((server) => server.server === "mock");
  assert.ok(context);
  assert.ok((context?.toolCount ?? 0) >= 7);
  assert.ok(context?.bloated.some((tool) => tool.name === "bloated_tool"));
  assert.ok(context?.unused.some((tool) => tool.name === "unused_tool"));
  assert.ok((context?.reclaimableTokens ?? 0) > 0);

  await writeFile(join(dir, "report.txt"), textReport.stdout, "utf8");
});

test("wrap propagates a missing upstream command as exit 127", { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-missing-"));
  const ledger = join(dir, "ledger.jsonl");
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawnCli(["wrap", "--ledger", ledger, "--", "agent-tool-ledger-missing-binary"], process.env);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin?.end();
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stderr }));
  });
  assert.equal(result.code, 127);
  assert.match(result.stderr, /failed to start/);
});

test("SIGTERM tears down the child and records session_end", { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-signal-"));
  const ledger = join(dir, "ledger.jsonl");
  const child = spawnCli(
    ["wrap", "--name", "hang", "--ledger", ledger, "--", process.execPath, "-e", "setInterval(() => {}, 1000)"],
    process.env,
  );
  const captured = collect(child);
  await new Promise((resolve) => setTimeout(resolve, 200));
  child.kill("SIGTERM");
  const code = await Promise.race([
    captured.done,
    new Promise<number>((_, reject) => setTimeout(() => reject(new Error("proxy ignored SIGTERM")), 5000)),
  ]);
  assert.equal(code, 143);
  const ledgerText = await readFile(ledger, "utf8");
  assert.match(ledgerText, /"type":"session_end"/);
  assert.match(ledgerText, /"signal":"SIGTERM"/);
});
