import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgv } from "../src/args.js";
import {
  isLedgerHookCommand,
  ledgerWriteKey,
  parseHookArgv,
  peerMismatches,
  runDoctor,
  splitCommand,
} from "../src/doctor.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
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
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function isolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    PATH: extra.PATH ?? `${dirname(process.execPath)}:/usr/bin:/bin`,
    CODEX_HOME: extra.CODEX_HOME ?? join(home, ".codex"),
    DSH_HOME: extra.DSH_HOME ?? join(home, ".dsh"),
    AGENT_TOOL_LEDGER_PATH: extra.AGENT_TOOL_LEDGER_PATH ?? join(home, ".agent-tool-ledger", "ledger.jsonl"),
    AGENT_TOOL_LEDGER_DSH_APP_CLI: extra.AGENT_TOOL_LEDGER_DSH_APP_CLI ?? join(home, "no-desktop-dsh"),
    ...extra,
  };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function ledgerHooks(command: string): Record<string, unknown> {
  return {
    hooks: {
      PreToolUse: [{ hooks: [{ type: "command", command }] }],
      PostToolUse: [{ hooks: [{ type: "command", command }] }],
    },
  };
}

test("parseArgv accepts doctor flags", () => {
  const parsed = parseArgv(["doctor", "--json", "--ledger", "/tmp/ledger.jsonl"]);
  assert.equal(parsed.kind, "doctor");
  if (parsed.kind === "doctor") {
    assert.equal(parsed.json, true);
    assert.equal(parsed.ledger, "/tmp/ledger.jsonl");
  }
  const bad = parseArgv(["doctor", "--nope"]);
  assert.equal(bad.kind, "error");
});

test("splitCommand and ledger hook detection cover quoted node + cli.js", () => {
  assert.deepEqual(splitCommand(`"/opt/node" "/opt/agent-tool-ledger/dist/cli.js" hook --policy "/tmp/p.json"`), [
    "/opt/node",
    "/opt/agent-tool-ledger/dist/cli.js",
    "hook",
    "--policy",
    "/tmp/p.json",
  ]);
  assert.equal(
    isLedgerHookCommand(`"/missing/node" "/missing/agent-tool-ledger/dist/cli.js" hook --dialect claude-code`),
    true,
  );
  assert.equal(isLedgerHookCommand("echo keep-me"), false);
  assert.deepEqual(parseHookArgv(`agent-tool-ledger hook --policy "$HOME/.agent-tool-ledger/policy.json"`, "/tmp/home"), [
    "agent-tool-ledger",
    "hook",
    "--policy",
    "/tmp/home/.agent-tool-ledger/policy.json",
  ]);
});

test("peerMismatches flags exact dsh peers that do not match the runtime", () => {
  const mismatches = peerMismatches(
    {
      version: "0.3.0-rc.1",
      peerDependencies: {
        "@deepseek-ai/cordis": "~4.3.0",
        "@deepseek-ai/dsh-agent": "0.3.0-rc.1",
        "@deepseek-ai/dsh-hook-protocol": "0.3.0-rc.1",
      },
    },
    "0.4.0-rc.1",
  );
  assert.ok(mismatches.some((entry) => entry.includes("@deepseek-ai/dsh-agent@0.3.0-rc.1")));
  assert.ok(mismatches.some((entry) => entry.includes("installed 0.3.0-rc.1")));
});

test("doctor reports a healthy Claude Code setup", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-cc-"));
  const env = isolatedEnv(home);
  const setup = await run(["setup", "claude-code"], env);
  assert.equal(setup.code, 0, setup.stderr);

  const payload =
    '{"session_id":"abc123","transcript_path":"/tmp/t.jsonl","cwd":"/tmp","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"npm test"},"tool_response":{"stdout":"ok"},"tool_use_id":"toolu_ok","duration_ms":4}';
  const hook = await run(
    ["hook", "--dialect", "claude-code", "--policy", join(home, ".agent-tool-ledger", "policy.json")],
    env,
    payload,
  );
  assert.equal(hook.code, 0, hook.stderr);

  const result = await run(["doctor"], env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ok\s+claude-code\.config/);
  assert.match(result.stdout, /ok\s+claude-code\.PreToolUse\.executable/);
  assert.match(result.stdout, /ok\s+claude-code\.PreToolUse\.version/);
  assert.match(result.stdout, /skipped\s+codex\.config/);
  assert.match(result.stdout, /ok\s+ledger\.claude-code/);
  assert.match(result.stdout, /Claude Code/);
  assert.equal(result.stdout.includes("hook:claude-code"), false);
  assert.match(result.stdout, /doctor: ok/);

  const json = await run(["doctor", "--json"], env);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { checks: Array<{ id: string }> };
  assert.ok(parsed.checks.some((entry) => entry.id === "ledger.claude-code"));
  assert.equal(
    parsed.checks.some((entry) => entry.id === "ledger.hook:claude-code"),
    false,
  );
});

test("doctor fails when dsh-hooks.json points at a missing node path", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-dsh-node-"));
  const missingNode = join(home, ".hermes", "bin", "node");
  const missingCli = join(home, ".hermes", "lib", "agent-tool-ledger", "dist", "cli.js");
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(`${JSON.stringify(missingNode)} ${JSON.stringify(missingCli)} hook --dialect claude-code --host dsh`),
  );
  const result = await run(["doctor"], isolatedEnv(home));
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /fail\s+dsh\.PreToolUse\.executable/);
  assert.match(result.stdout, new RegExp(missingNode.replaceAll("/", "\\/")));
  assert.match(result.stdout, /broken/);
  assert.match(result.stdout, /fix:/);
});

test("doctor fails when dsh hook plugin peers do not match the runtime", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-dsh-peer-"));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  const dshStub = join(bin, "dsh");
  await writeFile(dshStub, "#!/bin/sh\necho 0.4.0-rc.1\n", "utf8");
  await chmod(dshStub, 0o755);

  const profile = join(home, ".dsh", "profiles", "desktop");
  await writeJson(join(profile, "package.json"), {
    name: "dsh-profile-desktop",
    dependencies: {
      "@deepseek-ai/dsh-hooks-claude-code": "0.3.0-rc.1",
      "@deepseek-ai/dsh-hook-protocol": "0.3.0-rc.1",
    },
  });
  await writeJson(join(profile, "node_modules", "@deepseek-ai", "dsh-hooks-claude-code", "package.json"), {
    name: "@deepseek-ai/dsh-hooks-claude-code",
    version: "0.3.0-rc.1",
    peerDependencies: {
      "@deepseek-ai/dsh-agent": "0.3.0-rc.1",
      "@deepseek-ai/dsh-hook-protocol": "0.3.0-rc.1",
    },
  });
  await writeJson(join(profile, "node_modules", "@deepseek-ai", "dsh-hook-protocol", "package.json"), {
    name: "@deepseek-ai/dsh-hook-protocol",
    version: "0.3.0-rc.1",
    peerDependencies: {
      "@deepseek-ai/dsh-session": "0.3.0-rc.1",
    },
  });

  const env = isolatedEnv(home, { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` });
  const result = await run(["doctor"], env);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /ok\s+dsh\.runtime\s+dsh runtime 0\.4\.0-rc\.1/);
  assert.match(result.stdout, /fail\s+dsh\.profile\.desktop\.@deepseek-ai\/dsh-hooks-claude-code/);
  assert.match(result.stdout, /mismatch/);
  assert.match(
    result.stdout,
    /dsh plugin --profile desktop add @deepseek-ai\/dsh-hooks-claude-code@0\.4\.0-rc\.1 @deepseek-ai\/dsh-hook-protocol@0\.4\.0-rc\.1/,
  );
  assert.match(result.stdout, /restart dsh/);
});

test("doctor skips every host when nothing is installed and exits 0", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-empty-"));
  const result = await run(["doctor"], isolatedEnv(home));
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /skipped\s+claude-code\.config/);
  assert.match(result.stdout, /skipped\s+codex\.config/);
  assert.match(result.stdout, /skipped\s+dsh\.config/);
  assert.match(result.stdout, /skipped\s+dsh\.runtime/);
  assert.match(result.stdout, /skipped\s+ledger/);
  assert.match(result.stdout, /not installed/);
  assert.doesNotMatch(result.stdout, /^fail\s/m);
  assert.match(result.stdout, /doctor: ok/);

  const json = await run(["doctor", "--json"], isolatedEnv(home));
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { ok: boolean; checks: Array<{ status: string }> };
  assert.equal(parsed.ok, true);
  assert.ok(parsed.checks.every((entry) => entry.status === "skipped" || entry.status === "ok"));
});

test("ledgerWriteKey splits dsh records by server even when source is hook:claude-code", () => {
  assert.equal(ledgerWriteKey({ source: "hook:claude-code", server: "dsh" }), "dsh");
  assert.equal(ledgerWriteKey({ source: "hook:claude-code", server: "claude-code" }), "claude-code");
  assert.equal(ledgerWriteKey({ source: "hook:claude-code", server: "filesystem", host: "dsh" }), "dsh");
});

test("doctor version probe failure names the cli.js script, not only node", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-probe-"));
  const missingCli = join(home, "missing", "agent-tool-ledger", "dist", "cli.js");
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(`${JSON.stringify(process.execPath)} ${JSON.stringify(missingCli)} hook --dialect claude-code --host dsh`),
  );
  const result = await run(["doctor"], isolatedEnv(home));
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /fail\s+dsh\.PreToolUse\.version/);
  assert.match(result.stdout, new RegExp(missingCli.replaceAll("/", "\\/")));
  assert.match(result.stdout, /--version failed/);
  assert.doesNotMatch(result.stdout, new RegExp(`broken: ${process.execPath.replaceAll("/", "\\/")} --version failed`));
});

test("doctor version probe failure does not print hook args or secrets", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-secret-"));
  const missingCli = join(home, "missing", "agent-tool-ledger", "dist", "cli.js");
  const secret = "sk-TESTSECRET123";
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(missingCli)} --token ${secret} hook --dialect claude-code --host dsh`,
    ),
  );
  const env = isolatedEnv(home);
  const text = await run(["doctor"], env);
  assert.equal(text.code, 1, text.stdout + text.stderr);
  assert.match(text.stdout, /fail\s+dsh\.PreToolUse\.version/);
  assert.match(text.stdout, new RegExp(missingCli.replaceAll("/", "\\/")));
  assert.doesNotMatch(text.stdout, /sk-TESTSECRET/);
  assert.doesNotMatch(text.stderr, /sk-TESTSECRET/);

  const json = await run(["doctor", "--json"], env);
  assert.equal(json.code, 1, json.stdout + json.stderr);
  assert.doesNotMatch(json.stdout, /sk-TESTSECRET/);
  assert.doesNotMatch(json.stderr, /sk-TESTSECRET/);
});

test("doctor shows dsh and Claude Code last writes separately", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-split-"));
  const env = isolatedEnv(home);
  const setup = await run(["setup", "claude-code"], env);
  assert.equal(setup.code, 0, setup.stderr);
  const cliJs = cli;
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(cliJs)} hook --dialect claude-code --host dsh --policy ${JSON.stringify(join(home, ".agent-tool-ledger", "policy.json"))}`,
    ),
  );

  const claudePayload =
    '{"session_id":"cc1","transcript_path":"/tmp/t.jsonl","cwd":"/tmp","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"npm test"},"tool_response":{"stdout":"ok"},"tool_use_id":"toolu_cc","duration_ms":4}';
  const dshPayload =
    '{"session_id":"dsh1","transcript_path":"/tmp/t.jsonl","cwd":"/tmp","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"bash","tool_input":{"command":"npm test"},"tool_response":{"stdout":"ok"},"tool_use_id":"toolu_dsh"}';
  assert.equal(
    (await run(["hook", "--dialect", "claude-code", "--policy", join(home, ".agent-tool-ledger", "policy.json")], env, claudePayload))
      .code,
    0,
  );
  assert.equal(
    (
      await run(
        ["hook", "--dialect", "claude-code", "--host", "dsh", "--policy", join(home, ".agent-tool-ledger", "policy.json")],
        env,
        dshPayload,
      )
    ).code,
    0,
  );

  const result = await run(["doctor"], env);
  assert.match(result.stdout, /ok\s+ledger\.claude-code\s+last write /);
  assert.match(result.stdout, /ok\s+ledger\.dsh\s+last write /);
  assert.match(result.stdout, /\(Claude Code\)/);
  assert.match(result.stdout, /\(dsh\)/);
  assert.equal(result.stdout.includes("hook:claude-code"), false);
});

test("doctor attributes a dsh MCP-only session with a dsh sibling record to dsh", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-dsh-mcp-"));
  const env = isolatedEnv(home);
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} hook --dialect claude-code --host dsh --policy ${JSON.stringify(join(home, ".agent-tool-ledger", "policy.json"))}`,
    ),
  );
  await writeJson(join(home, ".agent-tool-ledger", "policy.json"), { defaultAction: "allow", rules: [] });
  const dshBash =
    '{"session_id":"dsh-mcp","transcript_path":"/tmp/t.jsonl","cwd":"/tmp","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"bash","tool_input":{"command":"npm test"},"tool_response":{"stdout":"ok"},"tool_use_id":"toolu_dsh_bash"}';
  const dshMcp =
    '{"session_id":"dsh-mcp","transcript_path":"/tmp/t.jsonl","cwd":"/tmp","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"mcp__filesystem__read_file","tool_input":{"path":"/tmp/README.md"},"tool_response":{"content":"ok"},"tool_use_id":"toolu_dsh_mcp"}';
  assert.equal(
    (
      await run(
        ["hook", "--dialect", "claude-code", "--host", "dsh", "--policy", join(home, ".agent-tool-ledger", "policy.json")],
        env,
        dshBash,
      )
    ).code,
    0,
  );
  assert.equal(
    (
      await run(
        ["hook", "--dialect", "claude-code", "--host", "dsh", "--policy", join(home, ".agent-tool-ledger", "policy.json")],
        env,
        dshMcp,
      )
    ).code,
    0,
  );
  const result = await run(["doctor"], env);
  assert.match(result.stdout, /ok\s+ledger\.dsh\s+last write /);
  assert.equal(result.stdout.includes("ledger.claude-code"), false);
  assert.equal(result.stdout.includes("hook:claude-code"), false);
});

test("doctor warns when dsh-hooks.json is configured but dsh is not on PATH", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-dsh-path-"));
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} hook --dialect claude-code --host dsh`,
    ),
  );
  const missingFallback = join(home, "no-such-dsh");
  const report = await runDoctor({
    home,
    env: isolatedEnv(home),
    dshFallbackCli: missingFallback,
    ledgerPath: join(home, ".agent-tool-ledger", "ledger.jsonl"),
  });
  const runtime = report.checks.find((entry) => entry.id === "dsh.runtime");
  assert.equal(runtime?.status, "warn");
  assert.match(runtime?.summary ?? "", /peer check skipped/);
  assert.match(runtime?.hint ?? "", /PATH/);
  assert.match(runtime?.hint ?? "", /\/usr\/local\/bin/);
  assert.equal(report.ok, true);

  const cliResult = await run(["doctor"], isolatedEnv(home, { AGENT_TOOL_LEDGER_DSH_APP_CLI: missingFallback }));
  assert.equal(cliResult.code, 0, cliResult.stdout + cliResult.stderr);
  assert.match(cliResult.stdout, /warn\s+dsh\.runtime/);
  assert.match(cliResult.stdout, /peer check skipped/);
  assert.match(cliResult.stdout, /doctor: ok/);
});

test("doctor uses the Desktop app dsh CLI fallback when dsh is not on PATH", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-dsh-fallback-"));
  const fallback = join(home, "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh");
  await mkdir(dirname(fallback), { recursive: true });
  await writeFile(fallback, "#!/bin/sh\necho 0.4.0-rc.1\n", "utf8");
  await chmod(fallback, 0o755);
  await writeJson(
    join(home, ".agent-tool-ledger", "dsh-hooks.json"),
    ledgerHooks(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} hook --dialect claude-code --host dsh`,
    ),
  );
  const profile = join(home, ".dsh", "profiles", "desktop");
  await writeJson(join(profile, "package.json"), {
    name: "dsh-profile-desktop",
    dependencies: {
      "@deepseek-ai/dsh-hooks-claude-code": "0.4.0-rc.1",
      "@deepseek-ai/dsh-hook-protocol": "0.4.0-rc.1",
    },
  });
  await writeJson(join(profile, "node_modules", "@deepseek-ai", "dsh-hooks-claude-code", "package.json"), {
    name: "@deepseek-ai/dsh-hooks-claude-code",
    version: "0.4.0-rc.1",
    peerDependencies: {
      "@deepseek-ai/dsh-agent": "0.4.0-rc.1",
    },
  });
  await writeJson(join(profile, "node_modules", "@deepseek-ai", "dsh-hook-protocol", "package.json"), {
    name: "@deepseek-ai/dsh-hook-protocol",
    version: "0.4.0-rc.1",
    peerDependencies: {
      "@deepseek-ai/dsh-session": "0.4.0-rc.1",
    },
  });

  const report = await runDoctor({
    home,
    env: isolatedEnv(home),
    dshFallbackCli: fallback,
    ledgerPath: join(home, ".agent-tool-ledger", "ledger.jsonl"),
  });
  const runtime = report.checks.find((entry) => entry.id === "dsh.runtime");
  assert.equal(runtime?.status, "ok");
  assert.match(runtime?.summary ?? "", /dsh runtime 0\.4\.0-rc\.1/);
  assert.match(runtime?.summary ?? "", new RegExp(fallback.replaceAll("/", "\\/")));
  assert.ok(report.checks.some((entry) => entry.id.includes("dsh-hooks-claude-code") && entry.status === "ok"));
});

test("doctor fails on malformed JSON and names the file path", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-doctor-bad-json-"));
  const settings = join(home, ".claude", "settings.json");
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, "{not json", "utf8");
  const result = await run(["doctor"], isolatedEnv(home));
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /fail\s+claude-code\.config/);
  assert.match(result.stdout, /parse error/);
  assert.match(result.stdout, new RegExp(settings.replaceAll("/", "\\/")));
});
