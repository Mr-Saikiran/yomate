import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptKey, encodeFrame, encodeClientFrame, FrameParser, OPCODES } from '../src/websocket.js';

test('accept key matches the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('parser decodes masked frames of every length form', () => {
  for (const size of [0, 5, 125, 126, 1000, 65535, 65536, 70000]) {
    const payload = Buffer.alloc(size, 'a');
    const parser = new FrameParser({ maxPayload: 100000 });
    const [frame] = parser.push(encodeClientFrame(OPCODES.TEXT, payload));
    assert.equal(frame.opcode, OPCODES.TEXT);
    assert.equal(frame.fin, true);
    assert.equal(frame.payload.length, size);
    assert.ok(frame.payload.equals(payload));
  }
});

test('parser handles frames split across chunks and several frames in one chunk', () => {
  const parser = new FrameParser();
  const a = encodeClientFrame(OPCODES.TEXT, 'hello');
  const b = encodeClientFrame(OPCODES.TEXT, 'world');
  const all = Buffer.concat([a, b]);
  const frames = [];
  for (let i = 0; i < all.length; i += 3) frames.push(...parser.push(all.subarray(i, i + 3)));
  assert.deepEqual(frames.map((f) => f.payload.toString()), ['hello', 'world']);
});

test('parser rejects unmasked and oversized frames', () => {
  assert.throws(() => new FrameParser().push(encodeFrame(OPCODES.TEXT, 'x')), /masked/);
  assert.throws(() => new FrameParser({ maxPayload: 10 }).push(encodeClientFrame(OPCODES.TEXT, 'x'.repeat(11))), /too big/);
});

test('server frames use the right header', () => {
  assert.deepEqual([...encodeFrame(OPCODES.TEXT, 'hi')], [0x81, 2, 0x68, 0x69]);
  const mid = encodeFrame(OPCODES.TEXT, Buffer.alloc(300));
  assert.equal(mid[1], 126);
  assert.equal(mid.readUInt16BE(2), 300);
});
