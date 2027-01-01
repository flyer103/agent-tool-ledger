import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const sampleLedger = fileURLToPath(new URL("../../docs/fixtures/sample-ledger.jsonl", import.meta.url));

interface PipeResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runPipedToHead(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: string; lines: number },
): Promise<PipeResult> {
  return new Promise((resolve, reject) => {
    void (async () => {
      const dir = await mkdtemp(join(tmpdir(), "atl-epipe-pipe-"));
      const errPath = join(dir, "stderr.txt");
      const stdinPath = join(dir, "stdin.txt");
      if (options.stdin !== undefined) {
        await writeFile(stdinPath, options.stdin, "utf8");
      }
      const redirect = options.stdin === undefined ? "" : `< "$ATL_STDIN"`;
      const script = `"$ATL_NODE" "$ATL_CLI" "$@" ${redirect} 2>"$ATL_ERR" | head -n "$ATL_LINES"; exit \${PIPESTATUS[0]}`;
      const child = spawn("bash", ["-c", script, "bash", ...args], {
        env: {
          ...(options.env ?? process.env),
          ATL_NODE: process.execPath,
          ATL_CLI: cli,
          ATL_LINES: String(options.lines),
          ATL_ERR: errPath,
          ATL_STDIN: stdinPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let bashStderr = "";
      if (child.stdout === null || child.stderr === null) {
        reject(new Error("failed to open stdio pipes"));
        return;
      }
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        bashStderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        void readFile(errPath, "utf8")
          .catch(() => "")
          .then((stderr) => {
            resolve({ code, stdout, stderr: `${stderr}${bashStderr}` });
          }, reject);
      });
    })().catch(reject);
  });
}

function assertQuietBrokenPipe(result: PipeResult, label: string): void {
  assert.equal(result.stderr.includes("EPIPE"), false, `${label} stderr contained EPIPE:\n${result.stderr}`);
  assert.equal(result.stderr.includes("EIO"), false, `${label} stderr contained EIO:\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event/, `${label} printed an unhandled error`);
  assert.doesNotMatch(result.stderr, /^\s*at /m, `${label} printed a stack trace:\n${result.stderr}`);
  assert.ok(
    result.code === 141 || result.code === 0,
    `${label} exited ${String(result.code)}, expected 141 (SIGPIPE) or 0 if the write finished first`,
  );
}

test("setup claude-code | head -n 1 exits quietly on a closed stdout pipe", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-epipe-setup-"));
  const result = await runPipedToHead(["setup", "claude-code"], {
    env: { ...process.env, HOME: home },
    lines: 1,
  });
  assertQuietBrokenPipe(result, "setup");
  assert.match(result.stdout, /policy\.json/);
});

test("setup claude-code | head -n 0 exits 141 when stdout closes immediately", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-epipe-setup0-"));
  const result = await runPipedToHead(["setup", "claude-code"], {
    env: { ...process.env, HOME: home },
    lines: 0,
  });
  assertQuietBrokenPipe(result, "setup | head -n 0");
  assert.equal(result.code, 141);
});

test("report | head -n 1 exits quietly on a closed stdout pipe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-epipe-report-"));
  const ledger = join(dir, "ledger.jsonl");
  const lines: string[] = [];
  for (let session = 0; session < 20; session += 1) {
    lines.push(
      JSON.stringify({
        v: 1,
        type: "session_start",
        ts: "2027-01-01T07:00:00.000Z",
        sessionId: `s${session}`,
        server: "fs",
        command: "hook",
        redactSecrets: false,
        source: "wrap",
      }),
    );
    for (let i = 0; i < 80; i += 1) {
      lines.push(
        JSON.stringify({
          v: 1,
          type: "tool_call",
          ts: "2027-01-01T07:00:01.000Z",
          sessionId: `s${session}`,
          server: `server_${session}`,
          tool: `tool_${i}`,
          decision: "allow",
          durationMs: 10,
          argBytes: 8,
          resultBytes: 8000 + i,
          isError: false,
          secretFindings: [],
        }),
      );
    }
  }
  await writeFile(ledger, `${lines.join("\n")}\n`, "utf8");

  const human = await runPipedToHead(["report", "--ledger", ledger], { lines: 1 });
  assertQuietBrokenPipe(human, "report");

  const json = await runPipedToHead(["report", "--ledger", ledger, "--json"], { lines: 1 });
  assertQuietBrokenPipe(json, "report --json");
  assert.equal(json.code, 141);
});

test("init | head -n 0 exits quietly on a closed stdout pipe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-epipe-init-"));
  const out = join(dir, "agent-tool-ledger.policy.json");
  const result = await runPipedToHead(["init", "--out", out], { lines: 0 });
  assertQuietBrokenPipe(result, "init");
  assert.equal(result.code, 141);
});

test("hook | head -n 0 exits quietly on a closed stdout pipe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-epipe-hook-"));
  const policy = join(dir, "policy.json");
  await writeFile(
    policy,
    `${JSON.stringify({
      defaultAction: "allow",
      rules: [
        {
          id: "deny-destructive-shell",
          tool: "Bash",
          argPatterns: ["\\brm\\s+-rf\\b"],
          action: "deny",
          reason: "Destructive shell command",
        },
      ],
    })}\n`,
    "utf8",
  );
  const ledger = join(dir, "ledger.jsonl");
  const payload = `${JSON.stringify({
    session_id: "abc123",
    transcript_path: "/tmp/t.jsonl",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "rm -rf /tmp/x" },
    tool_use_id: "toolu_rm_deny",
  })}\n`;
  const result = await runPipedToHead(["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger], {
    stdin: payload,
    lines: 0,
  });
  assertQuietBrokenPipe(result, "hook");
  assert.equal(result.code, 141);
});

test("sample report | head -n 3 does not print EPIPE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-epipe-sample-"));
  const ledger = join(dir, "ledger.jsonl");
  await copyFile(sampleLedger, ledger);
  const result = await runPipedToHead(["report", "--ledger", ledger], { lines: 3 });
  assertQuietBrokenPipe(result, "report | head -n 3");
  assert.match(result.stdout, /agent-tool-ledger/);
});
