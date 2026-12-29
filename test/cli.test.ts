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

  const version = await run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "0.2.0");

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
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /--host must be a non-empty name with no whitespace/);

  const spaced = await run(["hook", "--host", "dsh desktop"]);
  assert.equal(spaced.code, 2);
  assert.match(spaced.stderr, /--host must be a non-empty name with no whitespace/);
});
