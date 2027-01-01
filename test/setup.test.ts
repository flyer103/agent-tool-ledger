import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseArgv } from "../src/args.js";
import { STARTER_POLICY } from "../src/policy.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function run(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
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
  });
}

test("parseArgv accepts setup hosts and rejects unknown ones", () => {
  const cc = parseArgv(["setup", "claude-code"]);
  assert.equal(cc.kind, "setup");
  if (cc.kind === "setup") assert.equal(cc.host, "claude-code");
  const bad = parseArgv(["setup", "cursor"]);
  assert.equal(bad.kind, "error");
  const missing = parseArgv(["setup"]);
  assert.equal(missing.kind, "error");
});

test("setup claude-code writes policy and settings, then stays idempotent", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-setup-cc-"));
  const env = { ...process.env, HOME: home, PATH: process.env.PATH ?? "" };
  const first = await run(["setup", "claude-code"], env);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /wrote .*policy\.json/);
  assert.match(first.stdout, /updated .*settings\.json/);

  const policy = JSON.parse(await readFile(join(home, ".agent-tool-ledger", "policy.json"), "utf8")) as typeof STARTER_POLICY;
  assert.deepEqual(policy, STARTER_POLICY);
  const destructive = policy.rules.find((rule) => rule.id === "deny-destructive-shell");
  assert.ok(destructive);
  assert.equal(Array.isArray(destructive?.tool) && destructive.tool.includes("Bash"), true);
  const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")) as {
    hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }>; PostToolUse: unknown[] };
  };
  const command = settings.hooks.PreToolUse[0]?.hooks[0]?.command ?? "";
  assert.match(command, /hook --dialect claude-code/);
  assert.match(command, /policy\.json/);
  assert.equal(settings.hooks.PostToolUse.length, 1);

  const second = await run(["setup", "claude-code"], env);
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /kept existing/);
  assert.match(second.stdout, /already configured/);
  const again = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")) as {
    hooks: { PreToolUse: unknown[] };
  };
  assert.equal(again.hooks.PreToolUse.length, 1);
});

test("setup preserves unrelated Claude Code settings and hooks", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-setup-merge-"));
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(
    join(home, ".claude", "settings.json"),
    `${JSON.stringify(
      {
        theme: "dark",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep-me" }] }],
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const result = await run(["setup", "claude-code"], { ...process.env, HOME: home });
  assert.equal(result.code, 0, result.stderr);
  const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")) as {
    theme: string;
    hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }> };
  };
  assert.equal(settings.theme, "dark");
  assert.equal(settings.hooks.PreToolUse.length, 2);
  assert.equal(settings.hooks.PreToolUse[0]?.hooks[0]?.command, "echo keep-me");
});

test("setup rejects invalid settings JSON with a clear error", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-setup-bad-"));
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", "settings.json"), "{not json", "utf8");
  const result = await run(["setup", "claude-code"], { ...process.env, HOME: home });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not valid JSON/);
});

test("setup codex writes hooks.json under CODEX_HOME", async () => {
  const home = await mkdtemp(join(tmpdir(), "atl-setup-cx-"));
  const codexHome = join(home, "custom-codex");
  const result = await run(["setup", "codex"], { ...process.env, HOME: home, CODEX_HOME: codexHome });
  assert.equal(result.code, 0, result.stderr);
  const hooks = JSON.parse(await readFile(join(codexHome, "hooks.json"), "utf8")) as {
    hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
  };
  assert.match(hooks.hooks.PreToolUse[0]?.hooks[0]?.command ?? "", /--dialect codex/);
});
