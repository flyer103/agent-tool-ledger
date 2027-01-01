#!/usr/bin/env node
/**
 * Rebuild docs/fixtures/sample-ledger.jsonl from sample-hooks.jsonl.
 * Uses obvious fake values only. SEARCH_RESULT_PLACEHOLDER is expanded to a
 * 40 KiB synthetic payload so the report can show an oversized-result suggestion.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = join(root, "dist/cli.js");
const hooksPath = join(root, "docs/fixtures/sample-hooks.jsonl");
const ledgerPath = join(root, "docs/fixtures/sample-ledger.jsonl");
const policyPath = join(root, "docs/fixtures/sample-policy.json");
const bulky = "S".repeat(40_000);

function runHook(payload, extraArgs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "hook", ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`hook exited ${code}: ${stderr}`));
      else resolve(stderr);
    });
    child.stdin.end(`${JSON.stringify(payload)}\n`);
  });
}

const policy = {
  defaultAction: "allow",
  secretAction: "warn",
  failClosed: false,
  recordMatchedArgs: false,
  rules: [
    {
      id: "deny-destructive-shell",
      tool: "*shell*",
      argPatterns: ["\\brm\\s+-rf\\b", "\\bmkfs\\b", "\\bdd\\s+if="],
      action: "deny",
      reason: "Destructive shell command",
    },
    {
      id: "warn-rm",
      tool: "Bash",
      argPatterns: ["\\brm\\s+-rf\\b"],
      action: "warn",
      reason: "Recursive delete",
    },
  ],
};

await mkdir(dirname(ledgerPath), { recursive: true });
await writeFile(policyPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
await writeFile(ledgerPath, "", "utf8");

const lines = (await readFile(hooksPath, "utf8")).split("\n").filter((line) => line.trim().length > 0);
for (const line of lines) {
  const payload = JSON.parse(line);
  const expanded = JSON.parse(JSON.stringify(payload).replaceAll("SEARCH_RESULT_PLACEHOLDER", bulky));
  const dialect = payload.session_id === "demo-dsh" ? "claude-code" : "claude-code";
  const host = payload.session_id === "demo-dsh" ? "dsh" : undefined;
  const args = [
    "--dialect",
    dialect,
    "--policy",
    policyPath,
    "--ledger",
    ledgerPath,
    "--redact-secrets",
  ];
  if (host !== undefined) args.push("--host", host);
  await runHook(expanded, args);
}

const ledger = await readFile(ledgerPath, "utf8");
if (ledger.includes("ghp_FAKE")) {
  throw new Error("sample ledger still contains the raw fake token");
}
process.stdout.write(`wrote ${ledgerPath} (${ledger.trim().split("\n").length} lines)\n`);
