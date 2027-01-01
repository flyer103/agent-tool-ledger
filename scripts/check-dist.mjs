import fs from "node:fs";
import path from "node:path";

const cliPath = "dist/cli.js";

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!fs.existsSync(cliPath) || !fs.statSync(cliPath).isFile()) {
  fail(
    `${cliPath} is missing. Run npm run build before npm publish so the published package keeps the CLI bin.`,
  );
}

const cliMtime = fs.statSync(cliPath).mtimeMs;

function checkStale(filePath) {
  if (fs.statSync(filePath).mtimeMs > cliMtime) {
    fail(
      `${cliPath} is stale because ${filePath} is newer. Run npm run build before npm publish.`,
    );
  }
}

function walkTs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTs(entryPath);
    } else if (entry.name.endsWith(".ts")) {
      checkStale(entryPath);
    }
  }
}

if (!fs.existsSync("src")) {
  fail("src/ is missing, so dist/cli.js cannot be checked for staleness.");
}

walkTs("src");
if (fs.existsSync("tsconfig.json")) {
  checkStale("tsconfig.json");
}
