export type FrameMode = 'ndjson' | 'content-length';

export interface Frame {
  mode: FrameMode;
  json: string;
}

export class FramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FramingError';
  }
}

const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Splits an MCP stdio byte stream into JSON-RPC frames.
 * Accepts both newline-delimited JSON (current MCP stdio spec) and
 * LSP-style Content-Length framing used by some older clients.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private mode: FrameMode | null = null;
  private bomChecked = false;

  push(chunk: Buffer): Frame[] {
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    this.stripBom();
    const frames: Frame[] = [];
    while (true) {
      const frame = this.readOne();
      if (!frame) break;
      frames.push(frame);
    }
    return frames;
  }

  private stripBom(): void {
    if (this.bomChecked || this.buffer.length < 3) return;
    if (this.buffer[0] === 0xef && this.buffer[1] === 0xbb && this.buffer[2] === 0xbf) {
      this.buffer = this.buffer.subarray(3);
    }
    this.bomChecked = true;
  }

  private readOne(): Frame | null {
    if (this.buffer.length === 0) return null;
    if (this.mode === null) {
      this.mode = detectMode(this.buffer);
      if (this.mode === null) return null;
    }
    return this.mode === 'ndjson' ? this.readNdjson() : this.readContentLength();
  }

  private readNdjson(): Frame | null {
    while (true) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline === -1) return null;
      let line = this.buffer.subarray(0, newline).toString('utf8');
      this.buffer = this.buffer.subarray(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim() === '') continue;
      return { mode: 'ndjson', json: line };
    }
  }

  private readContentLength(): Frame | null {
    const crlf = this.buffer.indexOf('\r\n\r\n');
    const lf = this.buffer.indexOf('\n\n');
    let headerEnd = -1;
    let separatorLength = 0;
    if (crlf !== -1 && (lf === -1 || crlf < lf)) {
      headerEnd = crlf;
      separatorLength = 4;
    } else if (lf !== -1) {
      headerEnd = lf;
      separatorLength = 2;
    } else {
      return null;
    }

    const headerText = this.buffer.subarray(0, headerEnd).toString('utf8');
    const match = /content-length:\s*(\d+)/i.exec(headerText);
    const rawLength = match?.[1];
    if (rawLength === undefined) {
      throw new FramingError('missing Content-Length header');
    }
    const length = Number(rawLength);
    if (!Number.isInteger(length) || length < 0 || length > MAX_FRAME_BYTES) {
      throw new FramingError(`invalid Content-Length: ${rawLength}`);
    }
    const bodyStart = headerEnd + separatorLength;
    if (this.buffer.length < bodyStart + length) return null;
    const json = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
    this.buffer = this.buffer.subarray(bodyStart + length);
    return { mode: 'content-length', json };
  }
}

export function encodeFrame(mode: FrameMode, json: string): Buffer {
  const body = Buffer.from(json, 'utf8');
  if (mode === 'ndjson') {
    return Buffer.concat([body, Buffer.from('\n')]);
  }
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

function detectMode(buffer: Buffer): FrameMode | null {
  const first = buffer[0];
  if (first === 0x7b || first === 0x5b) return 'ndjson';

  const newline = buffer.indexOf(0x0a);
  if (newline === -1) {
    const prefix = buffer.subarray(0, Math.min(buffer.length, 32)).toString('utf8');
    if (/^[A-Za-z-]+:/.test(prefix) || 'content-length:'.startsWith(prefix.toLowerCase())) {
      return null;
    }
    return buffer.length >= 32 ? 'ndjson' : null;
  }

  const firstLine = buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '');
  if (/^[A-Za-z-]+:/.test(firstLine)) return 'content-length';
  return 'ndjson';
}
