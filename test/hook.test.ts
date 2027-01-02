import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgv } from "../src/args.js";
import { detectDialect, handleHookEvent, splitToolName } from "../src/hook.js";
import { MemoryLedger } from "../src/ledger.js";
import { parsePolicy } from "../src/policy.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const GITHUB = `ghp_${"a".repeat(32)}9f2a`;

const CC_PRE = {
  session_id: "cc-sess",
  transcript_path: "/tmp/transcript.jsonl",
  cwd: "/tmp/project",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "npm test", description: "Run test suite" },
  tool_use_id: "toolu_01ABC",
};

const CC_POST = {
  ...CC_PRE,
  hook_event_name: "PostToolUse",
  tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
  duration_ms: 12,
};

const CODEX_PRE = {
  session_id: "cx-sess",
  transcript_path: null,
  cwd: "/tmp/project",
  hook_event_name: "PreToolUse",
  model: "gpt-5",
  permission_mode: "default",
  turn_id: "turn-1",
  tool_name: "Bash",
  tool_input: { command: "npm test" },
  tool_use_id: "call_1",
};

const CODEX_POST = {
  ...CODEX_PRE,
  hook_event_name: "PostToolUse",
  tool_response: "ok",
};

function runHook(
  payload: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "hook", ...args], { stdio: ["pipe", "pipe", "pipe"] });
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
    child.stdin.end(payload);
  });
}

test("detectDialect uses turn_id or a null transcript_path", () => {
  assert.equal(detectDialect(CC_PRE), "claude-code");
  assert.equal(detectDialect(CODEX_PRE), "codex");
  assert.equal(detectDialect({ transcript_path: null, hook_event_name: "SessionStart" }), "codex");
  assert.equal(detectDialect(CC_PRE, "codex"), "codex");
});

test("splitToolName uses the host label for built-in tools and keeps MCP server names", () => {
  assert.deepEqual(splitToolName("bash", "claude-code"), { server: "claude-code", tool: "bash" });
  assert.deepEqual(splitToolName("bash", "dsh"), { server: "dsh", tool: "bash" });
  assert.deepEqual(splitToolName("mcp__filesystem__read_file", "dsh"), {
    server: "filesystem",
    tool: "read_file",
  });
});

test("parseArgv accepts --host and rejects empty or whitespace names", () => {
  const ok = parseArgv(["hook", "--dialect", "claude-code", "--host", "dsh"]);
  assert.equal(ok.kind, "hook");
  if (ok.kind === "hook") assert.equal(ok.host, "dsh");

  const empty = parseArgv(["hook", "--host", ""]);
  assert.equal(empty.kind, "error");
  if (empty.kind === "error") assert.match(empty.message, /--host must be a non-empty name with no whitespace/);

  const spaced = parseArgv(["hook", "--host", "dsh desktop"]);
  assert.equal(spaced.kind, "error");
  if (spaced.kind === "error") assert.match(spaced.message, /--host must be a non-empty name with no whitespace/);
});

test("claude-code and codex allow a clean PreToolUse with empty stdout", async () => {
  const ledger = new MemoryLedger();
  const policy = parsePolicy({ defaultAction: "allow", rules: [] });
  const cc = await handleHookEvent(`${JSON.stringify(CC_PRE)}\n`, {
    policy,
    ledger,
    redactSecrets: false,
  });
  assert.equal(cc.exitCode, 0);
  assert.equal(cc.stdout, "");
  const cx = await handleHookEvent(JSON.stringify(CODEX_PRE), { policy, ledger, redactSecrets: false });
  assert.equal(cx.exitCode, 0);
  assert.equal(cx.stdout, "");
  assert.equal(ledger.records.length, 0);
});

test("policy deny emits dialect-specific PreToolUse output and a ledger line", async () => {
  const ledger = new MemoryLedger();
  const policy = parsePolicy({
    defaultAction: "allow",
    rules: [{ id: "no-rm", tool: "Bash", argPatterns: ["rm -rf"], action: "deny", reason: "destructive" }],
  });
  const ccPayload = { ...CC_PRE, tool_input: { command: "rm -rf /tmp/x" } };
  const cc = await handleHookEvent(JSON.stringify(ccPayload), { policy, ledger, redactSecrets: false });
  assert.equal(cc.exitCode, 0);
  const ccOut = JSON.parse(cc.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  assert.equal(ccOut.hookSpecificOutput.permissionDecision, "deny");
  assert.match(ccOut.hookSpecificOutput.permissionDecisionReason, /no-rm/);

  const cxPayload = { ...CODEX_PRE, tool_input: { command: "rm -rf /tmp/x" } };
  const cx = await handleHookEvent(JSON.stringify(cxPayload), { policy, ledger, redactSecrets: false });
  const cxOut = JSON.parse(cx.stdout) as { decision: string; reason: string };
  assert.equal(cxOut.decision, "block");
  assert.match(cxOut.reason, /destructive/);

  const calls = ledger.records.filter((record) => record.type === "tool_call");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.type === "tool_call" ? calls[0].source : "", "hook:claude-code");
  assert.equal(calls[1]?.type === "tool_call" ? calls[1].source : "", "hook:codex");
  assert.equal(calls[0]?.type === "tool_call" ? calls[0].decision : "", "deny");
});

test("secret in tool input is redacted in the ledger and denied when configured", async () => {
  const ledger = new MemoryLedger();
  const policy = parsePolicy({ defaultAction: "allow", secretAction: "deny", rules: [] });
  const payload = { ...CC_PRE, tool_input: { command: `echo ${GITHUB}` } };
  const result = await handleHookEvent(JSON.stringify(payload), { policy, ledger, redactSecrets: false });
  assert.match(result.stdout, /"permissionDecision":"deny"/);
  const line = JSON.stringify(ledger.records);
  assert.equal(line.includes(GITHUB), false);
  assert.match(line, /ghp_\*\*\*\*9f2a/);
  assert.match(line, /"decision":"deny"/);
});

test("secret in tool output is recorded and blocked when configured", async () => {
  const ledger = new MemoryLedger();
  const policy = parsePolicy({ defaultAction: "allow", secretAction: "deny", rules: [] });
  const payload = {
    ...CC_POST,
    tool_response: { stdout: `token=${GITHUB}`, stderr: "", interrupted: false, isImage: false },
  };
  const result = await handleHookEvent(JSON.stringify(payload), { policy, ledger, redactSecrets: true });
  assert.match(result.stdout, /"decision":"block"/);
  assert.equal(result.stdout.includes(GITHUB), false);
  const line = JSON.stringify(ledger.records);
  assert.equal(line.includes(GITHUB), false);
  assert.match(line, /"direction":"result"/);
});

test("malformed stdin exits 0 and does not throw", async () => {
  const ledger = new MemoryLedger();
  const policy = parsePolicy({ defaultAction: "allow", rules: [] });
  const result = await handleHookEvent("{not json", { policy, ledger, redactSecrets: false });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.equal(ledger.records.length, 0);
});

test("codex degrades an ask policy to deny", async () => {
  const ledger = new MemoryLedger();
  const policy = parsePolicy({
    defaultAction: "allow",
    rules: [{ id: "confirm-write", tool: "Write", action: "ask", reason: "confirm writes" }],
  });
  const cc = await handleHookEvent(
    JSON.stringify({ ...CC_PRE, tool_name: "Write", tool_input: { file_path: "/tmp/a", content: "x" } }),
    { policy, ledger, redactSecrets: false },
  );
  const ccOut = JSON.parse(cc.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(ccOut.hookSpecificOutput.permissionDecision, "ask");

  const cx = await handleHookEvent(
    JSON.stringify({ ...CODEX_PRE, tool_name: "Write", tool_input: { command: "" } }),
    { policy, ledger, redactSecrets: false },
  );
  const cxOut = JSON.parse(cx.stdout) as { decision: string; reason: string };
  assert.equal(cxOut.decision, "block");
  assert.match(cxOut.reason, /ask degraded to deny/);
});

test("PreToolUse warn writes a ledger line for a policy rule and for secretAction warn", async () => {
  const warnPolicy = parsePolicy({
    defaultAction: "allow",
    rules: [{ id: "warn-rm", tool: "Bash", argPatterns: ["rm -rf"], action: "warn", reason: "destructive" }],
  });
  const warnLedger = new MemoryLedger();
  const warnPre = { ...CC_PRE, tool_input: { command: "rm -rf /tmp/x" }, tool_use_id: "toolu_01WARN" };
  const warned = await handleHookEvent(JSON.stringify(warnPre), {
    policy: warnPolicy,
    ledger: warnLedger,
    redactSecrets: false,
  });
  assert.equal(warned.exitCode, 0);
  assert.equal(warned.stdout, "");
  const warnCalls = warnLedger.records.filter((record) => record.type === "tool_call");
  assert.equal(warnCalls.length, 1);
  assert.equal(warnCalls[0]?.type === "tool_call" ? warnCalls[0].decision : "", "warn");
  assert.equal(warnCalls[0]?.type === "tool_call" ? warnCalls[0].matchedRule : "", "warn-rm");

  const secretPolicy = parsePolicy({ defaultAction: "allow", secretAction: "warn", rules: [] });
  const secretLedger = new MemoryLedger();
  const secretPre = {
    ...CC_PRE,
    tool_input: { command: `echo ${GITHUB}` },
    tool_use_id: "toolu_01SECWARN",
  };
  await handleHookEvent(JSON.stringify(secretPre), {
    policy: secretPolicy,
    ledger: secretLedger,
    redactSecrets: false,
  });
  const secretCalls = secretLedger.records.filter((record) => record.type === "tool_call");
  assert.equal(secretCalls.length, 1);
  assert.equal(secretCalls[0]?.type === "tool_call" ? secretCalls[0].decision : "", "warn");
  assert.equal(JSON.stringify(secretLedger.records).includes(GITHUB), false);
});

test("cli hook warn then PostToolUse reports warned 1 and counts the call once", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-hook-warn-"));
  const ledger = join(dir, "ledger.jsonl");
  const policy = join(dir, "policy.json");
  await writeFile(
    policy,
    `${JSON.stringify({
      defaultAction: "allow",
      rules: [{ id: "warn-rm", tool: "Bash", argPatterns: ["rm -rf"], action: "warn", reason: "destructive" }],
    })}\n`,
    "utf8",
  );

  const pre = {
    session_id: "cc-sess",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "rm -rf /tmp/x" },
    tool_use_id: "toolu_01WARN",
  };
  const post = {
    ...pre,
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false },
    duration_ms: 8,
  };

  const preResult = await runHook(`${JSON.stringify(pre)}\n`, ["--policy", policy, "--ledger", ledger]);
  assert.equal(preResult.code, 0, preResult.stderr);
  assert.equal(preResult.stdout, "");

  const postResult = await runHook(`${JSON.stringify(post)}\n`, ["--policy", policy, "--ledger", ledger]);
  assert.equal(postResult.code, 0, postResult.stderr);

  const report = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "report", "--ledger", ledger, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(report.code, 0);
  const parsed = JSON.parse(report.stdout) as {
    summary: { total: number; warned: number; allowed: number; denied: number };
  };
  assert.equal(parsed.summary.warned, 1);
  assert.equal(parsed.summary.total, 1);
  assert.equal(parsed.summary.allowed, 0);
  assert.equal(parsed.summary.denied, 0);
});

test("cli hook records PostToolUse and report shows hook sources", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-hook-"));
  const ledger = join(dir, "ledger.jsonl");
  const policy = join(dir, "policy.json");
  await writeFile(policy, `${JSON.stringify({ defaultAction: "allow", rules: [] })}\n`, "utf8");

  const allowed = await runHook(`${JSON.stringify(CC_PRE)}\n`, ["--policy", policy, "--ledger", ledger]);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");

  const post = await runHook(`${JSON.stringify(CC_POST)}\n`, ["--policy", policy, "--ledger", ledger]);
  assert.equal(post.code, 0, post.stderr);

  const denied = await runHook("{nope", ["--ledger", ledger]);
  assert.equal(denied.code, 0);
  assert.equal(denied.stdout, "");
  assert.match(denied.stderr, /malformed hook stdin/);

  const text = await readFile(ledger, "utf8");
  assert.match(text, /"source":"hook:claude-code"/);
  assert.equal(text.includes(GITHUB), false);

  const report = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "report", "--ledger", ledger], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(report.code, 0);
  assert.match(report.stdout, /hook:claude-code/);
});

test("cli hook --host dsh reports dsh/bash and hook:claude-code", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-hook-dsh-"));
  const ledger = join(dir, "ledger.jsonl");
  const policy = join(dir, "policy.json");
  await writeFile(policy, `${JSON.stringify({ defaultAction: "allow", rules: [] })}\n`, "utf8");

  const pre = {
    session_id: "dsh-sess",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "bash",
    tool_input: { command: "ls" },
    tool_use_id: "toolu_dsh_bash",
  };
  const post = {
    ...pre,
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
  };
  const mcpPost = {
    session_id: "dsh-sess",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "mcp__filesystem__read_file",
    tool_input: { path: "/tmp/project/README.md" },
    tool_response: { content: "ok" },
    tool_use_id: "toolu_dsh_mcp",
  };

  const args = ["--dialect", "claude-code", "--host", "dsh", "--policy", policy, "--ledger", ledger];
  const preResult = await runHook(`${JSON.stringify(pre)}\n`, args);
  assert.equal(preResult.code, 0, preResult.stderr);
  const postResult = await runHook(`${JSON.stringify(post)}\n`, args);
  assert.equal(postResult.code, 0, postResult.stderr);
  const mcpResult = await runHook(`${JSON.stringify(mcpPost)}\n`, args);
  assert.equal(mcpResult.code, 0, mcpResult.stderr);

  const text = await readFile(ledger, "utf8");
  assert.match(text, /"server":"dsh"/);
  assert.match(text, /"tool":"bash"/);
  assert.match(text, /"server":"filesystem"/);
  assert.match(text, /"tool":"read_file"/);
  assert.match(text, /"source":"hook:claude-code"/);
  assert.match(text, /"host":"dsh"/);
  assert.equal(text.includes('"server":"claude-code"'), false);

  const report = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "report", "--ledger", ledger], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(report.code, 0);
  assert.match(report.stdout, /dsh\/bash/);
  assert.match(report.stdout, /filesystem\/read_file/);
  assert.match(report.stdout, /hook:claude-code/);
  assert.equal(report.stdout.includes("claude-code/bash"), false);
});

test("hook writes argPreview only when recordMatchedArgs is on and the call matched", async () => {
  const jwt = [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ].join(".");
  const dshPre = {
    session_id: "dsh-sess",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "bash",
    tool_input: { command: "ls" },
    tool_use_id: "toolu_dsh_allow",
  };
  const dshPost = {
    ...dshPre,
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
  };

  const offLedger = new MemoryLedger();
  const offPolicy = parsePolicy({ defaultAction: "allow", rules: [] });
  await handleHookEvent(JSON.stringify(dshPost), {
    dialect: "claude-code",
    host: "dsh",
    policy: offPolicy,
    ledger: offLedger,
    redactSecrets: false,
  });
  const offCall = offLedger.records.find((record) => record.type === "tool_call");
  assert.equal(offCall?.type === "tool_call" ? offCall.argPreview : "missing", undefined);

  const onPolicy = parsePolicy({
    defaultAction: "allow",
    recordMatchedArgs: true,
    secretAction: "warn",
    rules: [{ id: "warn-rm", tool: "bash", argPatterns: ["rm -rf"], action: "warn", reason: "destructive" }],
  });

  const allowLedger = new MemoryLedger();
  await handleHookEvent(JSON.stringify(dshPost), {
    dialect: "claude-code",
    host: "dsh",
    policy: onPolicy,
    ledger: allowLedger,
    redactSecrets: false,
  });
  const allowCall = allowLedger.records.find((record) => record.type === "tool_call");
  assert.equal(allowCall?.type === "tool_call" ? allowCall.decision : "", "allow");
  assert.equal(allowCall?.type === "tool_call" ? allowCall.argPreview : "missing", undefined);

  const warnLedger = new MemoryLedger();
  const warnPre = {
    ...dshPre,
    tool_input: { command: "rm -rf /tmp/build" },
    tool_use_id: "toolu_dsh_warn",
  };
  const warnPost = {
    ...warnPre,
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false },
  };
  await handleHookEvent(JSON.stringify(warnPre), {
    dialect: "claude-code",
    host: "dsh",
    policy: onPolicy,
    ledger: warnLedger,
    redactSecrets: false,
  });
  await handleHookEvent(JSON.stringify(warnPost), {
    dialect: "claude-code",
    host: "dsh",
    policy: onPolicy,
    ledger: warnLedger,
    redactSecrets: false,
  });
  const warnCalls = warnLedger.records.filter((record) => record.type === "tool_call");
  assert.equal(warnCalls.length, 2);
  for (const record of warnCalls) {
    assert.equal(record.type === "tool_call" ? record.argPreview : "", '{"command":"rm -rf /tmp/build"}');
  }

  const secretLedger = new MemoryLedger();
  const secretPost = {
    ...dshPre,
    hook_event_name: "PostToolUse",
    tool_input: { command: `curl -H 'Authorization: ${jwt}' https://example.test` },
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
    tool_use_id: "toolu_dsh_jwt",
  };
  await handleHookEvent(JSON.stringify(secretPost), {
    dialect: "claude-code",
    host: "dsh",
    policy: onPolicy,
    ledger: secretLedger,
    redactSecrets: false,
  });
  const secretLine = JSON.stringify(secretLedger.records);
  assert.equal(secretLine.includes(jwt), false);
  const secretCall = secretLedger.records.find((record) => record.type === "tool_call");
  assert.equal(secretCall?.type === "tool_call" ? secretCall.decision : "", "warn");
  const preview = secretCall?.type === "tool_call" ? secretCall.argPreview : undefined;
  assert.ok(preview);
  assert.equal(preview?.includes(jwt), false);
  assert.match(preview ?? "", /eyJ\*\*\*\*/);
});

test("cli dsh hook report shows Context Load and matched previews", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-hook-dsh-load-"));
  const ledger = join(dir, "ledger.jsonl");
  const policy = join(dir, "policy.json");
  await writeFile(
    policy,
    `${JSON.stringify({
      defaultAction: "allow",
      recordMatchedArgs: true,
      secretAction: "warn",
      rules: [{ id: "warn-rm", tool: "bash", argPatterns: ["rm -rf"], action: "warn", reason: "destructive" }],
    })}\n`,
    "utf8",
  );

  const jwt = [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ].join(".");
  const args = ["--dialect", "claude-code", "--host", "dsh", "--policy", policy, "--ledger", ledger];
  const heavy = "R".repeat(2520);
  const inspectPost = {
    session_id: "dsh-load",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "cordis_inspect",
    tool_input: { query: "hooks" },
    tool_response: { stdout: heavy, stderr: "", interrupted: false, isImage: false },
    tool_use_id: "toolu_dsh_inspect",
  };
  const bashPost = {
    session_id: "dsh-load",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "bash",
    tool_input: { command: "ls" },
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
    tool_use_id: "toolu_dsh_ls",
  };
  const warnPre = {
    session_id: "dsh-load",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PreToolUse",
    tool_name: "bash",
    tool_input: { command: "rm -rf /tmp/build" },
    tool_use_id: "toolu_dsh_warn",
  };
  const warnPost = {
    ...warnPre,
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false },
  };
  const jwtPost = {
    session_id: "dsh-load",
    transcript_path: "/tmp/dsh-transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "bash",
    tool_input: { command: `echo ${jwt}` },
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
    tool_use_id: "toolu_dsh_jwt",
  };

  for (const payload of [inspectPost, bashPost, warnPre, warnPost, jwtPost]) {
    const result = await runHook(`${JSON.stringify(payload)}\n`, args);
    assert.equal(result.code, 0, result.stderr);
  }

  const ledgerText = await readFile(ledger, "utf8");
  assert.equal(ledgerText.includes(jwt), false);
  assert.match(ledgerText, /"argPreview":/);
  assert.match(ledgerText, /"server":"dsh"/);
  assert.match(ledgerText, /"source":"hook:claude-code"/);
  const records = ledgerText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; decision?: string; tool?: string; argPreview?: string });
  const allowed = records.filter((record) => record.type === "tool_call" && record.decision === "allow");
  assert.ok(allowed.length >= 2);
  for (const record of allowed) {
    assert.equal(record.argPreview, undefined);
  }

  const textReport = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "report", "--ledger", ledger], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(textReport.code, 0);
  assert.match(textReport.stdout, /latency   n\/a \(hook mode\)/);
  assert.match(textReport.stdout, /avg tok/);
  assert.match(textReport.stdout, /Context Load/);
  assert.match(textReport.stdout, /dsh\/cordis_inspect/);
  assert.match(textReport.stdout, /Matched Calls/);
  assert.match(textReport.stdout, /rm -rf \/tmp\/build/);
  assert.equal(textReport.stdout.includes(jwt), false);

  const jsonReport = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "report", "--ledger", ledger, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(jsonReport.code, 0);
  const parsed = JSON.parse(jsonReport.stdout) as {
    summary: { hookMode: boolean };
    contextLoad: { tools: Array<{ tool: string; totalEstTokens: number }>; heaviest: Array<{ tool: string }> } | null;
    matched: Array<{ argPreview?: string }>;
    secrets: Array<{ argPreview?: string }>;
  };
  assert.equal(parsed.summary.hookMode, true);
  assert.equal(parsed.contextLoad?.tools[0]?.tool, "cordis_inspect");
  assert.ok((parsed.contextLoad?.heaviest[0]?.tool ?? "") === "cordis_inspect");
  assert.ok(parsed.matched.some((row) => row.argPreview?.includes("rm -rf /tmp/build")));
  assert.ok(parsed.secrets.some((row) => (row.argPreview ?? "").includes("eyJ****")));
});

test("cli hook without --host keeps the dialect as the built-in server label", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-hook-host-default-"));
  const ledger = join(dir, "ledger.jsonl");
  const payload = {
    session_id: "cc-sess",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "bash",
    tool_input: { command: "ls" },
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false },
    tool_use_id: "toolu_default_host",
  };
  const post = await runHook(`${JSON.stringify(payload)}\n`, ["--dialect", "claude-code", "--ledger", ledger]);
  assert.equal(post.code, 0, post.stderr);
  const text = await readFile(ledger, "utf8");
  assert.match(text, /"server":"claude-code"/);
  assert.match(text, /"source":"hook:claude-code"/);
});
