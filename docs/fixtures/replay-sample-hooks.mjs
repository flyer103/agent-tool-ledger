#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const root = process.env.ROOT;
const cli = process.env.CLI ?? "agent-tool-ledger";
const policy = process.env.POLICY;
const ledger = process.env.LEDGER;
if (!root || !policy || !ledger) {
  throw new Error("ROOT, POLICY, and LEDGER must be set");
}

const bulky = "S".repeat(40_000);
await mkdir(dirname(ledger), { recursive: true });
await writeFile(ledger, "", "utf8");

function runHook(payload, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, ["hook", ...args], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`hook exited ${code}`));
      else resolve();
    });
    child.stdin.end(`${JSON.stringify(payload)}\n`);
  });
}

const lines = (await readFile(join(root, "docs/fixtures/sample-hooks.jsonl"), "utf8"))
  .split("\n")
  .filter((line) => line.trim().length > 0);

for (const line of lines) {
  const payload = JSON.parse(line.replaceAll("SEARCH_RESULT_PLACEHOLDER", bulky));
  const args = ["--dialect", "claude-code", "--policy", policy, "--ledger", ledger, "--redact-secrets"];
  if (payload.session_id === "demo-dsh") args.push("--host", "dsh");
  await runHook(payload, args);
}
