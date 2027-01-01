import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  evaluatePolicy,
  LEGACY_STARTER_DESTRUCTIVE_SHELL_RULE,
  parsePolicy,
  STARTER_POLICY,
  STARTER_SHELL_TOOLS,
} from "../src/policy.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const LEGACY_STARTER_POLICY = {
  defaultAction: "allow",
  rules: [
    { ...LEGACY_STARTER_DESTRUCTIVE_SHELL_RULE, argPatterns: [...LEGACY_STARTER_DESTRUCTIVE_SHELL_RULE.argPatterns] },
    {
      id: "warn-env-and-secrets",
      tool: "*env*",
      action: "warn",
      reason: "Environment or secret-bearing tool",
    },
    {
      id: "deny-force-delete",
      tool: "*delete*",
      argPatterns: ['"force"\\s*:\\s*true'],
      action: "deny",
      reason: "Forced delete",
    },
  ],
};

const CLIENT_SHELL_TOOLS = [
  { client: "legacy-mcp", tool: "shell", dialect: "claude-code" as const },
  { client: "claude-code", tool: "Bash", dialect: "claude-code" as const },
  { client: "dsh", tool: "bash", dialect: "claude-code" as const },
  { client: "codex", tool: "Bash", dialect: "codex" as const },
  { client: "codex-exec", tool: "exec_command", dialect: "codex" as const },
  { client: "codex-local-shell", tool: "local_shell", dialect: "codex" as const },
  { client: "cursor", tool: "Shell", dialect: "claude-code" as const },
  { client: "cursor-legacy", tool: "run_terminal_cmd", dialect: "claude-code" as const },
  { client: "claude-code-powershell", tool: "PowerShell", dialect: "claude-code" as const },
  { client: "claude-code-monitor", tool: "Monitor", dialect: "claude-code" as const },
];

function run(
  args: string[],
  stdin?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

function preToolUse(tool: string, command: string, dialect: "claude-code" | "codex"): Record<string, unknown> {
  if (dialect === "codex") {
    return {
      session_id: "cx-sess",
      transcript_path: null,
      cwd: "/tmp/project",
      hook_event_name: "PreToolUse",
      turn_id: "turn-1",
      tool_name: tool,
      tool_input: { command },
      tool_use_id: `call_${tool}`,
    };
  }
  return {
    session_id: "cc-sess",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: { command },
    tool_use_id: `toolu_${tool}`,
  };
}

test("fresh init policy blocks rm -rf for each client shell tool and allows a benign command", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-shell-init-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  const init = await run(["init", "--out", policy]);
  assert.equal(init.code, 0, init.stderr);

  const written = JSON.parse(await readFile(policy, "utf8")) as {
    rules: Array<{ id: string; tool: unknown }>;
  };
  const deny = written.rules.find((rule) => rule.id === "deny-destructive-shell");
  assert.deepEqual(deny?.tool, [...STARTER_SHELL_TOOLS]);

  for (const entry of CLIENT_SHELL_TOOLS) {
    const denied = await run(
      ["hook", "--dialect", entry.dialect, "--policy", policy, "--ledger", ledger],
      `${JSON.stringify(preToolUse(entry.tool, "rm -rf /tmp/x", entry.dialect))}\n`,
    );
    assert.equal(denied.code, 0, `${entry.client} ${entry.tool}: ${denied.stderr}`);
    assert.match(
      denied.stdout,
      /deny-destructive-shell/,
      `${entry.client} tool ${entry.tool} should be blocked, got stdout=${JSON.stringify(denied.stdout)} stderr=${denied.stderr}`,
    );

    const allowed = await run(
      ["hook", "--dialect", entry.dialect, "--policy", policy, "--ledger", ledger],
      `${JSON.stringify(preToolUse(entry.tool, "ls /tmp", entry.dialect))}\n`,
    );
    assert.equal(allowed.code, 0, `${entry.client} benign ${entry.tool}: ${allowed.stderr}`);
    assert.equal(allowed.stdout, "", `${entry.client} tool ${entry.tool} benign command should be allowed`);
  }
});

test("legacy starter policy still loads and warns with the update instruction", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-shell-legacy-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(LEGACY_STARTER_POLICY, null, 2)}\n`, "utf8");
  await writeFile(ledger, "", "utf8");

  const parsed = parsePolicy(LEGACY_STARTER_POLICY, policy);
  assert.equal(parsed.rules[0]?.tool, "*shell*");
  assert.equal(
    evaluatePolicy(parsed, { server: "claude-code", tool: "shell", arguments: { command: "rm -rf /tmp/x" } }).action,
    "deny",
  );
  assert.equal(
    evaluatePolicy(parsed, { server: "claude-code", tool: "Bash", arguments: { command: "rm -rf /tmp/x" } }).action,
    "allow",
  );

  const report = await run(["report", "--policy", policy, "--ledger", ledger]);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stderr, /rule deny-destructive-shell still uses tool "\*shell\*"/);
  assert.match(report.stderr, /Claude Code Bash or dsh bash/);
  assert.match(report.stderr, /Edit that rule's tool to /);
  assert.match(report.stderr, /init --out .* --force/);

  const hook = await run(
    ["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger],
    `${JSON.stringify(preToolUse("Bash", "rm -rf /tmp/x", "claude-code"))}\n`,
  );
  assert.equal(hook.code, 0, hook.stderr);
  assert.equal(hook.stdout, "");
  assert.match(hook.stderr, /rule deny-destructive-shell still uses tool "\*shell\*"/);
});

test("fresh starter policy does not warn, and a string tool rule stays case-sensitive", { timeout: 15_000 }, async () => {
  const starter = parsePolicy(STARTER_POLICY, "starter");
  assert.equal(
    evaluatePolicy(starter, { server: "claude-code", tool: "Bash", arguments: { command: "rm -rf /tmp/x" } }).action,
    "deny",
  );
  assert.equal(
    evaluatePolicy(starter, { server: "dsh", tool: "bash", arguments: { command: "rm -rf /tmp/x" } }).action,
    "deny",
  );
  assert.equal(
    evaluatePolicy(starter, { server: "claude-code", tool: "Bash", arguments: { command: "ls" } }).action,
    "allow",
  );

  const userRule = parsePolicy({
    defaultAction: "allow",
    rules: [{ id: "deny-bash", tool: "Bash", argPatterns: ["rm -rf"], action: "deny", reason: "destructive" }],
  });
  assert.equal(
    evaluatePolicy(userRule, { server: "claude-code", tool: "Bash", arguments: { command: "rm -rf /tmp/x" } }).action,
    "deny",
  );
  assert.equal(
    evaluatePolicy(userRule, { server: "dsh", tool: "bash", arguments: { command: "rm -rf /tmp/x" } }).action,
    "allow",
  );

  const dir = await mkdtemp(join(tmpdir(), "atl-shell-fresh-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  const init = await run(["init", "--out", policy]);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(ledger, "", "utf8");
  const report = await run(["report", "--policy", policy, "--ledger", ledger]);
  assert.equal(report.code, 0, report.stderr);
  assert.equal(report.stderr.includes("deny-destructive-shell still uses tool"), false);
});

test("tool arrays match any listed name and reject empty or invalid values", () => {
  const policy = parsePolicy({
    defaultAction: "allow",
    rules: [{ id: "deny-shells", tool: ["Bash", "bash"], argPatterns: ["rm -rf"], action: "deny" }],
  });
  assert.equal(evaluatePolicy(policy, { server: "x", tool: "Bash", arguments: { command: "rm -rf /tmp/x" } }).action, "deny");
  assert.equal(evaluatePolicy(policy, { server: "x", tool: "bash", arguments: { command: "rm -rf /tmp/x" } }).action, "deny");
  assert.equal(evaluatePolicy(policy, { server: "x", tool: "Shell", arguments: { command: "rm -rf /tmp/x" } }).action, "allow");

  assert.throws(() => parsePolicy({ rules: [{ tool: [], action: "deny" }] }), /tool must be a non-empty string or a non-empty array/);
  assert.throws(() => parsePolicy({ rules: [{ tool: [""], action: "deny" }] }), /tool must be a non-empty string or a non-empty array/);
  assert.throws(() => parsePolicy({ rules: [{ tool: 1, action: "deny" }] }), /tool must be a non-empty string or a non-empty array/);
});
