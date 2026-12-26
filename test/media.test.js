import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sniff, parseRange } from '../src/media.js';

test('sniff detects allowed formats by their bytes', () => {
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpg');
  assert.equal(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'png');
  assert.equal(sniff(Buffer.from('GIF89a......')), 'gif');
  assert.equal(sniff(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(sniff(Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0', 'latin1')), 'mp4');
  assert.equal(sniff(Buffer.from('\0\0\0\x14ftypqt  \0\0\0\0', 'latin1')), 'mov');
  assert.equal(sniff(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])), 'webm');
});

test('sniff refuses everything else', () => {
  assert.equal(sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), null);
  assert.equal(sniff(Buffer.from('<!DOCTYPE html><script>')), null);
  assert.equal(sniff(Buffer.from('%PDF-1.7 hello')), null);
});

test('parseRange', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'invalid');
  assert.equal(parseRange('bytes=0-1,5-6', 100), null);
});

test('sniff works on plain Uint8Arrays too (Cloudflare Worker)', () => {
  assert.equal(sniff(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'png');
  assert.equal(sniff(new TextEncoder().encode('\0\0\0\x18ftypisom\0\0\0\0')), 'mp4');
  assert.equal(sniff(new TextEncoder().encode('<svg></svg>')), null);
});

test('voice uploads keep only audio containers', async () => {
  const { storedExtension } = await import('../src/filetypes.js');
  assert.equal(storedExtension('webm', true), 'weba');
  assert.equal(storedExtension('mp4', true), 'm4a');
  assert.equal(storedExtension('ogg', true), 'ogg');
  assert.equal(storedExtension('png', true), null);
  assert.equal(storedExtension('webm', false), 'webm');
  assert.equal(sniff(Buffer.from('OggS\0\x02\0\0\0\0\0\0')), 'ogg');
});
