import { closeSync, createReadStream, createWriteStream, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export type ConfirmResult = 'yes' | 'no' | 'unavailable' | 'timeout';

export interface TtyHandles {
  input: Readable;
  output: Writable;
  close: () => void;
}

export type TtyOpener = () => TtyHandles | null;

/**
 * MCP stdio uses stdin for JSON-RPC, so confirmation cannot read from stdin.
 * When a controlling terminal exists, ask there. Otherwise the caller denies.
 */
export async function confirmOnTty(
  prompt: string,
  timeoutMs: number,
  openTty: TtyOpener = openDefaultTty,
): Promise<ConfirmResult> {
  const tty = openTty();
  if (!tty) return 'unavailable';

  const rl = createInterface({ input: tty.input, output: tty.output, terminal: false });
  try {
    tty.output.write(`${prompt} `);
    const answer = await readLine(rl, timeoutMs);
    if (answer === 'timeout') return 'timeout';
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes' ? 'yes' : 'no';
  } finally {
    rl.close();
    tty.close();
  }
}

export function openDefaultTty(): TtyHandles | null {
  if (process.platform === 'win32') return null;
  let inFd: number;
  let outFd: number;
  try {
    inFd = openSync('/dev/tty', 'r');
    outFd = openSync('/dev/tty', 'w');
  } catch {
    return null;
  }
  const input = createReadStream('', { fd: inFd, autoClose: false });
  const output = createWriteStream('', { fd: outFd, autoClose: false });
  return {
    input,
    output,
    close: () => {
      input.destroy();
      output.destroy();
      try {
        closeSync(inFd);
      } catch {
        // already closed
      }
      try {
        closeSync(outFd);
      } catch {
        // already closed
      }
    },
  };
}

function readLine(
  rl: ReturnType<typeof createInterface>,
  timeoutMs: number,
): Promise<string | 'timeout'> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | 'timeout') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    rl.once('line', (line) => finish(line));
    rl.once('close', () => finish(''));
  });
}
