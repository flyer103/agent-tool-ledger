import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function run(args: string[], cwd?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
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

test("cli help and version", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /wrap/);
  assert.match(help.stdout, /hook/);
  assert.match(help.stdout, /--host <name>/);
  assert.match(help.stdout, /report/);
  assert.match(help.stdout, /init/);
  assert.match(help.stdout, /setup claude-code\|codex/);
  assert.match(help.stdout, /doctor \[--json\]/);

  const version = await run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "0.3.0");

  const shebang = await readFile(cli, "utf8");
  assert.equal(shebang.startsWith("#!/usr/bin/env node"), true);
});

test("init writes a starter policy and refuses to overwrite without --force", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atl-init-"));
  const out = join(dir, "agent-tool-ledger.policy.json");
  const first = await run(["init", "--out", out]);
  assert.equal(first.code, 0);
  const policy = JSON.parse(await readFile(out, "utf8")) as { defaultAction: string; rules: unknown[] };
  assert.equal(policy.defaultAction, "allow");
  assert.ok(policy.rules.length > 0);

  const second = await run(["init", "--out", out]);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /already exists/);

  const forced = await run(["init", "--out", out, "--force"]);
  assert.equal(forced.code, 0);
});

test("unknown commands and bad wrap usage exit 2", async () => {
  const unknown = await run(["nope"]);
  assert.equal(unknown.code, 2);
  const wrap = await run(["wrap", "--name", "fs"]);
  assert.equal(wrap.code, 2);
  assert.match(wrap.stderr, /wrap requires/);
});

test("hook --host rejects empty and whitespace names", async () => {
  const empty = await run(["hook", "--host", ""]);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /--host must be a non-empty name with no whitespace/);

  const spaced = await run(["hook", "--host", "dsh desktop"]);
  assert.equal(spaced.code, 1);
  assert.match(spaced.stderr, /--host must be a non-empty name with no whitespace/);
});

test("hook usage errors exit 1 while wrap, report, and init usage errors stay 2", async () => {
  const dialect = await run(["hook", "--dialect", "dsh"]);
  assert.equal(dialect.code, 1);
  assert.match(dialect.stderr, /--dialect must be claude-code or codex/);

  const host = await run(["hook", "--host", ""]);
  assert.equal(host.code, 1);
  assert.match(host.stderr, /--host must be a non-empty name with no whitespace/);

  const unknown = await run(["hook", "--not-a-flag"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown hook argument --not-a-flag/);

  const wrap = await run(["wrap", "--nope"]);
  assert.equal(wrap.code, 2);

  const report = await run(["report", "--nope"]);
  assert.equal(report.code, 2);

  const init = await run(["init", "--nope"]);
  assert.equal(init.code, 2);
});
