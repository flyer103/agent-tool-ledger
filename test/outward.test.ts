import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { classifyCommandText, classifyOutward } from "../src/outward.js";
import { evaluatePolicy, parsePolicy } from "../src/policy.js";
import { buildReport, formatReport } from "../src/report.js";
import type { LedgerRecord, ToolCallRecord } from "../src/types.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function call(partial: Partial<ToolCallRecord> & Pick<ToolCallRecord, "tool" | "ts" | "argPreview">): ToolCallRecord {
  return {
    v: 1,
    type: "tool_call",
    sessionId: "s1",
    server: "claude-code",
    decision: "allow",
    durationMs: 4,
    argBytes: 32,
    resultBytes: 8,
    isError: false,
    secretFindings: [],
    source: "hook:claude-code",
    host: "claude-code",
    ...partial,
  };
}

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

const EXAMPLE_POLICY = {
  defaultAction: "allow",
  failClosed: true,
  rules: [
    {
      id: "ask-outward",
      tool: ["Bash", "bash", "exec_command", "local_shell", "shell_command", "Shell", "run_terminal_cmd"],
      outward: true,
      action: "ask",
      reason: "Outward, hard-to-reverse action",
    },
  ],
};

test("classifier finds each outward kind and ignores quoted echo", () => {
  assert.equal(classifyOutward("Bash", { command: "git push origin feature" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "git push --force origin main" })?.force, true);
  assert.equal(classifyOutward("Bash", { command: "git push --force-with-lease origin master" })?.defaultBranch, true);
  assert.equal(classifyOutward("Bash", { command: "git push origin +main" })?.force, true);
  assert.equal(classifyOutward("Bash", { command: "git push --tags" })?.kind, "git-tag");
  assert.equal(classifyOutward("Bash", { command: "git push origin v1.2.3" })?.kind, "git-tag");
  assert.equal(classifyOutward("Bash", { command: "git tag v1.2.3 && git push origin v1.2.3" })?.kind, "git-tag");
  assert.equal(classifyOutward("Bash", { command: "gh release create v9.9.9" })?.kind, "gh-release-create");
  assert.equal(classifyOutward("Bash", { command: "npm publish" })?.kind, "npm-publish");
  assert.equal(classifyOutward("bash", { command: "pnpm publish --access public" })?.kind, "npm-publish");
  assert.equal(classifyOutward("Bash", { command: "yarn publish" })?.kind, "npm-publish");
  assert.equal(classifyOutward("Bash", { command: "docker push ghcr.io/org/app:latest" })?.kind, "docker-push");
  assert.equal(classifyOutward("Bash", { command: "gh pr merge 12 --squash" })?.kind, "gh-pr-merge");
  assert.equal(classifyOutward("Bash", { command: 'echo "git push"' }), undefined);
  assert.equal(classifyOutward("Bash", { command: "echo git push" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "npm test && git status" }), undefined);
  assert.equal(classifyCommandText("npm test && git push origin main").length, 1);
  assert.equal(classifyOutward("Bash", { command: "sudo git push origin main" })?.defaultBranch, true);
  assert.equal(classifyOutward("Bash", { command: "bash -lc 'gh release create v1.0.0'" })?.kind, "gh-release-create");
  assert.equal(classifyOutward("Read", { file_path: "/tmp/git push" }), undefined);
});

test("policy outward rule reuses the classifier", () => {
  const policy = parsePolicy(EXAMPLE_POLICY, "example");
  assert.equal(
    evaluatePolicy(policy, { server: "claude-code", tool: "Bash", arguments: { command: "gh release create v9.9.9" } })
      .action,
    "ask",
  );
  assert.equal(
    evaluatePolicy(policy, { server: "claude-code", tool: "Bash", arguments: { command: 'echo "git push"' } }).action,
    "allow",
  );
  assert.equal(
    evaluatePolicy(policy, { server: "claude-code", tool: "Bash", arguments: { command: "ls" } }).action,
    "allow",
  );
  assert.throws(() => parsePolicy({ rules: [{ action: "ask", outward: "yes" }] }), /outward must be a boolean/);
});

test("report lists Outward Actions for each kind and omits the section when none", () => {
  const records: LedgerRecord[] = [
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:01.000Z",
      argPreview: '{"command":"git push --force origin main"}',
      toolUseId: "t1",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:02.000Z",
      argPreview: '{"command":"git push --tags"}',
      toolUseId: "t2",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:03.000Z",
      argPreview: '{"command":"gh release create v9.9.9"}',
      decision: "ask",
      toolUseId: "t3",
    }),
    call({
      tool: "bash",
      ts: "2027-01-01T10:00:04.000Z",
      sessionId: "dsh-1",
      server: "dsh",
      host: "dsh",
      argPreview: '{"command":"npm publish"}',
      toolUseId: "t4",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:05.000Z",
      sessionId: "cx-1",
      server: "codex",
      host: "codex",
      source: "hook:codex",
      argPreview: '{"command":"pnpm publish"}',
      toolUseId: "t5",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:06.000Z",
      argPreview: '{"command":"yarn publish"}',
      toolUseId: "t6",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:07.000Z",
      argPreview: '{"command":"docker push ghcr.io/org/app:1"}',
      decision: "deny",
      toolUseId: "t7",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:08.000Z",
      argPreview: '{"command":"gh pr merge 4 --squash"}',
      toolUseId: "t8",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:09.000Z",
      argPreview: '{"command":"echo \\"git push\\""}',
      toolUseId: "t9",
    }),
  ];

  const report = buildReport(records);
  assert.equal(report.outwardActions.length, 8);
  assert.deepEqual(
    report.outwardActions.map((row) => row.kind),
    ["git-push", "git-tag", "gh-release-create", "npm-publish", "npm-publish", "npm-publish", "docker-push", "gh-pr-merge"],
  );
  assert.equal(report.outwardActions[0]?.force, true);
  assert.equal(report.outwardActions[0]?.defaultBranch, true);
  assert.equal(report.outwardActions[2]?.decision, "ask");
  assert.equal(report.outwardActions[3]?.source, "dsh");
  assert.equal(report.outwardActions[4]?.source, "codex");

  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /Outward Actions/);
  assert.match(text, /8 calls/);
  assert.match(text, /git-push \(force, main\)/);
  assert.match(text, /git-tag/);
  assert.match(text, /gh-release-create/);
  assert.match(text, /npm-publish/);
  assert.match(text, /docker-push/);
  assert.match(text, /gh-pr-merge/);
  assert.match(text, /gh release create v9.9.9/);
  assert.equal(text.includes('echo "git push"') || text.includes('echo \\"git push\\"'), false);

  const empty = buildReport([
    call({ tool: "Bash", ts: "2027-01-01T10:00:01.000Z", argPreview: '{"command":"ls"}' }),
  ]);
  assert.equal(empty.outwardActions.length, 0);
  assert.equal(formatReport(empty, "/tmp/ledger.jsonl").includes("Outward Actions"), false);
});

test("hook records an allowed outward action so report can list it", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-outward-"));
  const ledger = join(dir, "ledger.jsonl");
  const payload = {
    session_id: "cc-out",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "gh release create v9.9.9" },
    tool_response: { stdout: "ok", stderr: "", interrupted: false },
    tool_use_id: "toolu_rel",
    duration_ms: 9,
  };
  const hook = await run(["hook", "--dialect", "claude-code", "--ledger", ledger], `${JSON.stringify(payload)}\n`);
  assert.equal(hook.code, 0, hook.stderr);
  const report = await run(["report", "--ledger", ledger]);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /Outward Actions/);
  assert.match(report.stdout, /gh-release-create/);
  assert.match(report.stdout, /gh release create v9.9.9/);
  const json = await run(["report", "--ledger", ledger, "--json"]);
  const parsed = JSON.parse(json.stdout) as { outwardActions: Array<{ kind: string; preview: string }> };
  assert.equal(parsed.outwardActions.length, 1);
  assert.equal(parsed.outwardActions[0]?.kind, "gh-release-create");
});

test("example fail-closed policy asks on Claude Code and dsh hook paths", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-outward-policy-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(EXAMPLE_POLICY, null, 2)}\n`, "utf8");
  await writeFile(ledger, "", "utf8");

  const cc = {
    session_id: "cc-sess",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "gh release create v9.9.9" },
    tool_use_id: "toolu_rel",
  };
  const asked = await run(
    ["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger],
    `${JSON.stringify(cc)}\n`,
  );
  assert.equal(asked.code, 0, asked.stderr);
  const ccOut = JSON.parse(asked.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  assert.equal(ccOut.hookSpecificOutput.permissionDecision, "ask");
  assert.match(ccOut.hookSpecificOutput.permissionDecisionReason, /ask-outward|Outward/);

  const dsh = {
    ...cc,
    session_id: "dsh-sess",
    tool_name: "bash",
    tool_use_id: "call_rel",
  };
  const dshAsked = await run(
    ["hook", "--dialect", "claude-code", "--host", "dsh", "--policy", policy, "--ledger", ledger],
    `${JSON.stringify(dsh)}\n`,
  );
  assert.equal(dshAsked.code, 0, dshAsked.stderr);
  const dshOut = JSON.parse(dshAsked.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(dshOut.hookSpecificOutput.permissionDecision, "ask");

  const echo = await run(
    ["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger],
    `${JSON.stringify({ ...cc, tool_input: { command: 'echo "git push"' }, tool_use_id: "toolu_echo" })}\n`,
  );
  assert.equal(echo.code, 0, echo.stderr);
  assert.equal(echo.stdout, "");
});
