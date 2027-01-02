import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { handleHookEvent } from "../src/hook.js";
import { MemoryLedger } from "../src/ledger.js";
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
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: env ?? process.env,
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

function throwingClassifier(): never {
  throw new Error("injected classifier failure");
}

async function hookWithThrowingClassifier(
  policyInput: unknown,
  payload: unknown,
  dialect?: "claude-code" | "codex",
): Promise<{ result: { exitCode: number; stdout: string }; ledger: MemoryLedger; logs: string[] }> {
  const ledger = new MemoryLedger();
  const logs: string[] = [];
  const result = await handleHookEvent(JSON.stringify(payload), {
    ...(dialect !== undefined ? { dialect } : {}),
    policy: parsePolicy(policyInput, "test"),
    ledger,
    redactSecrets: false,
    log: (message) => logs.push(message),
    classifyOutward: throwingClassifier,
  });
  return { result, ledger, logs };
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
  assert.equal(classifyOutward("Bash", { command: "git push --force-with-lease origin master" })?.defaultBranch, "yes");
  assert.equal(classifyOutward("Bash", { command: "git push --force-with-lease origin master" })?.defaultBranchName, "master");
  assert.equal(classifyOutward("Bash", { command: "git push origin +main" })?.force, true);
  assert.equal(classifyOutward("Bash", { command: "git push origin feature" })?.defaultBranch, "no");
  assert.equal(classifyOutward("Bash", { command: "git push" })?.defaultBranch, "unknown");
  assert.equal(classifyOutward("Bash", { command: "git push origin HEAD" })?.defaultBranch, "unknown");
  assert.equal(classifyOutward("Bash", { command: "git push --dry-run origin main" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "git push --dry-run=true origin main" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "git push -fn origin main" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "git push --dry-run=false origin main" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "git push -uf origin main" })?.force, true);
  assert.equal(classifyOutward("Bash", { command: "npm publish --dry-run" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "npm publish --dry-run=true" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "pnpm publish --dry-run" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "yarn publish --dry-run=true" }), undefined);
  assert.equal(classifyOutward("Bash", { command: "npm publish --dry-run=false" })?.kind, "npm-publish");
  assert.equal(classifyOutward("Bash", { command: "npm publish -n" })?.kind, "npm-publish");
  assert.equal(classifyOutward("Bash", { command: "pnpm publish -n" })?.kind, "npm-publish");
  assert.equal(classifyOutward("Bash", { command: "yarn publish -n" })?.kind, "npm-publish");
  assert.equal(classifyOutward("Bash", { command: "(git push --force origin main)" })?.force, true);
  assert.equal(classifyOutward("Bash", { command: "(cd x && git push origin main)" })?.defaultBranch, "yes");
  assert.equal(classifyOutward("Bash", { command: "if true; then git push origin main; fi" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "{ git push origin main; }" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "while true; do git push origin main; done" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "eval git push origin main" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "echo $(git push origin main)" })?.kind, "git-push");
  assert.equal(classifyOutward("Bash", { command: "echo `npm publish`" })?.kind, "npm-publish");
  assert.equal(classifyCommandText("git push origin main && npm publish").length, 2);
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
  assert.equal(classifyOutward("Bash", { command: "sudo git push origin main" })?.defaultBranch, "yes");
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
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:10.000Z",
      argPreview: '{"command":"git push --force origin main","description":"Force-push main"}',
      toolUseId: "t10",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:11.000Z",
      argPreview: "git push origin master",
      toolUseId: "t11",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:12.000Z",
      argPreview: "git push",
      toolUseId: "t12",
    }),
    call({
      tool: "Bash",
      ts: "2027-01-01T10:00:13.000Z",
      argPreview: "git push origin main && npm publish",
      toolUseId: "t13",
    }),
  ];

  const report = buildReport(records);
  assert.equal(report.outwardActions.length, 13);
  assert.deepEqual(
    report.outwardActions.map((row) => row.kind),
    [
      "git-push",
      "git-tag",
      "gh-release-create",
      "npm-publish",
      "npm-publish",
      "npm-publish",
      "docker-push",
      "gh-pr-merge",
      "git-push",
      "git-push",
      "git-push",
      "git-push",
      "npm-publish",
    ],
  );
  assert.equal(report.outwardActions[0]?.force, true);
  assert.equal(report.outwardActions[0]?.defaultBranch, "yes");
  assert.equal(report.outwardActions[0]?.preview, "git push --force origin main");
  assert.equal(report.outwardActions[2]?.decision, "ask");
  assert.equal(report.outwardActions[3]?.source, "dsh");
  assert.equal(report.outwardActions[4]?.source, "codex");
  assert.equal(report.outwardActions[8]?.preview, "git push --force origin main");
  assert.equal(report.outwardActions[9]?.defaultBranch, "yes");
  assert.equal(report.outwardActions[9]?.defaultBranchName, "master");
  assert.equal(report.outwardActions[10]?.defaultBranch, "unknown");
  assert.equal(report.outwardActions[11]?.preview, "git push origin main && npm publish");
  assert.equal(report.outwardActions[12]?.preview, "git push origin main && npm publish");

  const text = formatReport(report, "/tmp/ledger.jsonl");
  assert.match(text, /Outward Actions/);
  assert.match(text, /13 actions in 12 calls/);
  assert.match(text, /git-push \(force, main\)/);
  assert.match(text, /git-push \(master\)/);
  assert.match(text, /git-push \(default branch\?\)/);
  assert.match(text, /git-tag/);
  assert.match(text, /gh-release-create/);
  assert.match(text, /npm-publish/);
  assert.match(text, /docker-push/);
  assert.match(text, /gh-pr-merge/);
  assert.match(text, /gh release create v9.9.9/);
  const outwardStart = text.indexOf("Outward Actions");
  const outwardEnd = text.indexOf("\nContext Load", outwardStart);
  const outwardText = text.slice(outwardStart, outwardEnd === -1 ? undefined : outwardEnd);
  assert.equal(outwardText.includes('{"command"'), false);
  assert.equal(outwardText.includes("Force-push main"), false);
  assert.equal(outwardText.includes('echo "git push"') || outwardText.includes('echo \\"git push\\"'), false);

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

test("throwing classifier fail-closes or allows with a policy_error", async () => {
  const payload = {
    session_id: "cc-throw",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "git push --force origin main" },
    tool_use_id: "toolu_throw",
  };

  const closed = await hookWithThrowingClassifier({ ...EXAMPLE_POLICY, failClosed: true }, payload, "claude-code");
  assert.equal(closed.result.exitCode, 0);
  assert.match(closed.logs.join("\n"), /outward classifier failed/);
  const closedOut = JSON.parse(closed.result.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(closedOut.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(closed.ledger.records.some((record) => record.type === "policy_error"), true);
  const closedReport = formatReport(buildReport(closed.ledger.records), "/tmp/ledger.jsonl");
  assert.match(closedReport, /outward classifier failed: injected classifier failure; calls were denied \(failClosed\)/);
  assert.equal(closedReport.includes("policy invalid"), false);
  assert.equal(closedReport.includes("Fix the policy file"), false);

  const opened = await hookWithThrowingClassifier({ ...EXAMPLE_POLICY, failClosed: false }, payload, "claude-code");
  assert.equal(opened.result.exitCode, 0);
  assert.equal(opened.result.stdout, "");
  assert.match(opened.logs.join("\n"), /calls were allowed \(failClosed: false\)/);
  const openReport = formatReport(buildReport(opened.ledger.records), "/tmp/ledger.jsonl");
  assert.match(openReport, /outward classifier failed: injected classifier failure; calls were allowed \(failClosed: false\)/);

  const post = await hookWithThrowingClassifier(
    { ...EXAMPLE_POLICY, failClosed: true },
    { ...payload, hook_event_name: "PostToolUse", tool_response: { stdout: "ok" }, duration_ms: 4 },
    "claude-code",
  );
  const postOut = JSON.parse(post.result.stdout) as { decision: string; reason: string };
  assert.equal(postOut.decision, "block");
  assert.match(postOut.reason, /outward classifier failed/);

  const codex = await hookWithThrowingClassifier(
    { ...EXAMPLE_POLICY, failClosed: true },
    { ...payload, turn_id: "turn-1", transcript_path: null },
    "codex",
  );
  const codexOut = JSON.parse(codex.result.stdout) as {
    decision: string;
    hookSpecificOutput: { permissionDecision: string };
  };
  assert.equal(codexOut.decision, "block");
  assert.equal(codexOut.hookSpecificOutput.permissionDecision, "deny");
});

test("classifier throw keeps an existing deny or ask when failClosed is false", async () => {
  const payload = {
    session_id: "cc-keep",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "git push --force origin main" },
    tool_use_id: "toolu_keep",
  };
  const denyPolicy = {
    defaultAction: "allow",
    failClosed: false,
    rules: [{ id: "deny-bash", tool: "Bash", action: "deny", reason: "Deny all Bash" }],
  };
  const denied = await hookWithThrowingClassifier(denyPolicy, payload, "claude-code");
  assert.equal(denied.result.exitCode, 0);
  const denyOut = JSON.parse(denied.result.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(denyOut.hookSpecificOutput.permissionDecision, "deny");
  assert.match(denied.logs.join("\n"), /calls were denied/);

  const askPolicy = {
    defaultAction: "allow",
    failClosed: false,
    rules: [{ id: "ask-bash", tool: "Bash", action: "ask", reason: "Ask on Bash" }],
  };
  const asked = await hookWithThrowingClassifier(askPolicy, payload, "claude-code");
  assert.equal(asked.result.exitCode, 0);
  const askOut = JSON.parse(asked.result.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(askOut.hookSpecificOutput.permissionDecision, "ask");
  assert.match(asked.logs.join("\n"), /calls were asked/);
});

test("Call Summary asked count reconciles and approved asks show ask -> approved", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-outward-ask-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(EXAMPLE_POLICY, null, 2)}\n`, "utf8");
  await writeFile(ledger, "", "utf8");
  const pre = {
    session_id: "cc-ask",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "gh release create v9.9.9" },
    tool_use_id: "toolu_ask",
  };
  const asked = await run(["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger], `${JSON.stringify(pre)}\n`);
  assert.equal(asked.code, 0, asked.stderr);
  const pending = await run(["report", "--ledger", ledger, "--json"]);
  const pendingJson = JSON.parse(pending.stdout) as {
    summary: { total: number; allowed: number; asked: number; warned: number; denied: number };
  };
  assert.equal(pendingJson.summary.asked, 1);
  assert.equal(
    pendingJson.summary.allowed + pendingJson.summary.asked + pendingJson.summary.warned + pendingJson.summary.denied,
    pendingJson.summary.total,
  );
  const pendingText = await run(["report", "--ledger", ledger]);
  assert.match(pendingText.stdout, /asked     1/);
  assert.equal(pendingText.stdout.includes("should stay blocked"), false);

  const post = {
    ...pre,
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "ok", stderr: "", interrupted: false },
    duration_ms: 5,
  };
  const completed = await run(
    ["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger],
    `${JSON.stringify(post)}\n`,
  );
  assert.equal(completed.code, 0, completed.stderr);
  const approved = await run(["report", "--ledger", ledger]);
  assert.match(approved.stdout, /ask -> approved/);
  const approvedJson = JSON.parse((await run(["report", "--ledger", ledger, "--json"])).stdout) as {
    summary: { total: number; allowed: number; asked: number; warned: number; denied: number };
    suggestions: Array<{ text: string }>;
  };
  assert.equal(approvedJson.summary.allowed, 1);
  assert.equal(approvedJson.summary.asked, 0);
  assert.equal(
    approvedJson.summary.allowed + approvedJson.summary.asked + approvedJson.summary.warned + approvedJson.summary.denied,
    approvedJson.summary.total,
  );
  assert.equal(approvedJson.suggestions.some((row) => row.text.includes("should stay blocked")), false);
});

test("npm publish --dry-run is allowed and omitted from Outward Actions", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-outward-dry-"));
  const policy = join(dir, "policy.json");
  const ledger = join(dir, "ledger.jsonl");
  await writeFile(policy, `${JSON.stringify(EXAMPLE_POLICY, null, 2)}\n`, "utf8");
  await writeFile(ledger, "", "utf8");
  const payload = {
    session_id: "cc-dry",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "npm publish --dry-run" },
    tool_use_id: "toolu_dry",
  };
  const hook = await run(["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger], `${JSON.stringify(payload)}\n`);
  assert.equal(hook.code, 0, hook.stderr);
  assert.equal(hook.stdout, "");
  const post = await run(
    ["hook", "--dialect", "claude-code", "--policy", policy, "--ledger", ledger],
    `${JSON.stringify({ ...payload, hook_event_name: "PostToolUse", tool_response: { stdout: "ok" }, duration_ms: 3 })}\n`,
  );
  assert.equal(post.code, 0, post.stderr);
  const report = await run(["report", "--ledger", ledger]);
  assert.equal(report.stdout.includes("Outward Actions"), false);
});
