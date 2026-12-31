import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const CC_PRE = {
  session_id: "cc-sess",
  transcript_path: "/tmp/transcript.jsonl",
  cwd: "/tmp/project",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "npm test" },
  tool_use_id: "toolu_strict",
};

const MISSPELLED_RULES = {
  defaultAction: "allow",
  rule: [{ id: "deny-rm", tool: "Bash", argPatterns: ["rm -rf"], action: "deny", reason: "destructive" }],
};

const PATTERNS_TYPO = {
  defaultAction: "allow",
  rules: [{ id: "allow-safe", tool: "Bash", patterns: ["^ls$"], action: "allow", reason: "only ls" }],
};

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

test("report and wrap reject a misspelled top-level rules key", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-strict-rules-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(MISSPELLED_RULES, null, 2)}\n`, "utf8");
  await writeFile(ledger, "", "utf8");

  const report = await run(["report", "--policy", policy, "--ledger", ledger]);
  assert.equal(report.code, 1);
  assert.match(report.stderr, /unknown field "rule" \(did you mean "rules"\?\)/);
  assert.match(report.stderr, /policy\.json/);

  const wrap = await run(["wrap", "--policy", policy, "--ledger", ledger, "--", process.execPath, "-e", "process.exit(0)"]);
  assert.equal(wrap.code, 1);
  assert.match(wrap.stderr, /unknown field "rule" \(did you mean "rules"\?\)/);
});

test("report rejects patterns instead of argPatterns with a suggestion", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-strict-patterns-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(PATTERNS_TYPO, null, 2)}\n`, "utf8");
  await writeFile(ledger, "", "utf8");

  const report = await run(["report", "--policy", policy, "--ledger", ledger]);
  assert.equal(report.code, 1);
  assert.match(report.stderr, /rules\[0\]: unknown field "patterns" \(did you mean "argPatterns"\?\)/);
});

test("valid starter policy still loads through report --policy", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-strict-valid-"));
  const policy = join(dir, "agent-tool-ledger.policy.json");
  const ledger = join(dir, "ledger.jsonl");
  const init = await run(["init", "--out", policy]);
  assert.equal(init.code, 0, init.stderr);
  await writeFile(ledger, "", "utf8");
  const report = await run(["report", "--policy", policy, "--ledger", ledger]);
  assert.equal(report.code, 0, report.stderr);
});

test("hook with invalid policy denies when failClosed is true", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-strict-closed-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(
    policy,
    `${JSON.stringify({ ...MISSPELLED_RULES, failClosed: true }, null, 2)}\n`,
    "utf8",
  );

  const result = await run(["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger], `${JSON.stringify(CC_PRE)}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /unknown field "rule"/);
  const out = JSON.parse(result.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /unknown field "rule"/);
});

test("hook with invalid policy allows, logs stderr, and records policy_error when failClosed is false", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-strict-open-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(PATTERNS_TYPO, null, 2)}\n`, "utf8");

  const result = await run(["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger], `${JSON.stringify(CC_PRE)}\n`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown field "patterns" \(did you mean "argPatterns"\?\)/);

  const text = await readFile(ledger, "utf8");
  assert.match(text, /"type":"policy_error"/);
  assert.match(text, /unknown field \\"patterns\\"/);
  assert.equal(text.includes("npm test"), false);

  const report = await run(["report", "--ledger", ledger]);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /⚠ policy invalid: .*unknown field "patterns".* — rules NOT enforced/);
});
