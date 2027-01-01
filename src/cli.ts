#!/usr/bin/env node

import { main } from "./main.js";

const BROKEN_PIPE_EXIT = 141;

function isBrokenPipe(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === "EPIPE" || code === "EIO";
}

function exitOnBrokenPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (isBrokenPipe(err)) {
      process.exit(BROKEN_PIPE_EXIT);
    }
    throw err;
  });
}

exitOnBrokenPipe(process.stdout);
exitOnBrokenPipe(process.stderr);

main(process.argv)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agent-tool-ledger: ${message}\n`);
    process.exitCode = 1;
  });
