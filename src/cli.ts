#!/usr/bin/env node

import { main } from "./main.js";

main(process.argv)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agent-tool-ledger: ${message}\n`);
    process.exitCode = 1;
  });
