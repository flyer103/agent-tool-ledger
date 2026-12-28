import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeFrame, FrameDecoder, FramingError } from '../src/infra/framing.js';

const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

describe('stdio framing', () => {
  it('round-trips newline-delimited JSON across arbitrary chunk splits', () => {
    const payload = encodeFrame('ndjson', JSON.stringify(message));
    for (let split = 0; split <= payload.length; split += 1) {
      const decoder = new FrameDecoder();
      const frames = [
        ...decoder.push(payload.subarray(0, split)),
        ...decoder.push(payload.subarray(split)),
      ];
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.mode, 'ndjson');
      assert.deepEqual(JSON.parse(frames[0]?.json ?? ''), message);
    }
  });

  it('round-trips Content-Length frames and keeps two frames in one chunk', () => {
    const first = encodeFrame('content-length', JSON.stringify(message));
    const second = encodeFrame(
      'content-length',
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }),
    );
    const payload = Buffer.concat([first, second]);
    const decoder = new FrameDecoder();
    const frames = decoder.push(payload);
    assert.equal(frames.length, 2);
    assert.equal(frames[0]?.mode, 'content-length');
    assert.equal(JSON.parse(frames[1]?.json ?? '').id, 2);

    for (let split = 1; split < first.length; split += 3) {
      const slow = new FrameDecoder();
      const collected = [
        ...slow.push(first.subarray(0, split)),
        ...slow.push(first.subarray(split)),
      ];
      assert.equal(collected.length, 1, `split ${split}`);
      assert.deepEqual(JSON.parse(collected[0]?.json ?? ''), message);
    }
  });

  it('skips blank ndjson lines and rejects a missing Content-Length', () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push(Buffer.from(`\n${JSON.stringify(message)}\n\n`, 'utf8'));
    assert.equal(frames.length, 1);
    const broken = new FrameDecoder();
    assert.throws(
      () => broken.push(Buffer.from('Content-Type: application/json\r\n\r\n{}', 'utf8')),
      FramingError,
    );
  });
});
