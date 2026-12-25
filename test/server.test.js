// End-to-end: start the real server, talk to it with fetch and the
// WebSocket client built into Node 22.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createChatServer } from '../src/server.js';

let app;
let base;
let dataDir;

async function startApp() {
  const config = loadConfig({ dataDir, port: 0, host: '127.0.0.1', publicOrigin: '', maxImageBytes: 1024 * 1024, maxVideoBytes: 2 * 1024 * 1024 });
  app = await createChatServer(config);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
}

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'yomate-e2e-'));
  await startApp();
});
after(() => app.close());

class Client {
  constructor() {
    this.inbox = [];
    this.waiters = [];
    this.ws = new WebSocket(base.replace('http', 'ws') + '/ws');
    this.ws.onmessage = (e) => {
      const data = JSON.parse(e.data);
      const i = this.waiters.findIndex((w) => w.match(data));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(data);
      else this.inbox.push(data);
    };
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  next(match) {
    const i = this.inbox.findIndex(match);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for message')), 3000);
      this.waiters.push({ match, resolve: (d) => (clearTimeout(timer), resolve(d)) });
    });
  }
  close() {
    this.ws.close();
  }
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const MP4 = Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0', 'latin1'), Buffer.alloc(5000, 2)]);

test('serves the web page with security headers', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await res.text(), /yomate/);
});

test('text, image and video messages reach everyone in the room and are saved', async () => {
  const alice = new Client();
  const bob = new Client();
  await Promise.all([alice.opened, bob.opened]);

  alice.send({ t: 'join', room: 'family', user: 'Alice' });
  const joined = await alice.next((d) => d.t === 'joined');
  assert.deepEqual(joined.messages, []);
  bob.send({ t: 'join', room: 'family', user: 'Bob' });
  await bob.next((d) => d.t === 'joined');
  const presence = await alice.next((d) => d.t === 'presence' && d.online.length === 2);
  assert.deepEqual(presence.online, ['Alice', 'Bob']);

  alice.send({ t: 'msg', text: 'Hi Bob <b>!</b>', cid: 'c1' });
  const textMsg = await bob.next((d) => d.t === 'message');
  assert.equal(textMsg.message.text, 'Hi Bob <b>!</b>');
  assert.equal(textMsg.message.user, 'Alice');

  const img = await fetch(base + '/api/upload', { method: 'POST', body: PNG, headers: { 'Content-Type': 'image/png' } });
  assert.equal(img.status, 201);
  const imgInfo = await img.json();
  assert.equal(imgInfo.mime, 'image/png');
  bob.send({ t: 'media', url: imgInfo.url, name: 'cat.png', text: 'look' });
  const imgMsg = await alice.next((d) => d.t === 'message' && d.message.kind === 'image');
  assert.equal(imgMsg.message.media.url, imgInfo.url);
  assert.equal(imgMsg.message.media.mime, 'image/png');
  assert.equal(imgMsg.message.text, 'look');

  // The browser may claim any type: the server trusts the bytes.
  const vid = await fetch(base + '/api/upload', { method: 'POST', body: MP4, headers: { 'Content-Type': 'image/png' } });
  const vidInfo = await vid.json();
  assert.equal(vidInfo.mime, 'video/mp4');
  alice.send({ t: 'media', url: vidInfo.url, name: 'clip.mp4' });
  const vidMsg = await bob.next((d) => d.t === 'message' && d.message.kind === 'video');
  assert.equal(vidMsg.message.media.size, MP4.length);

  // Range requests let videos seek.
  const part = await fetch(base + vidInfo.url, { headers: { Range: 'bytes=0-99' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-99/${MP4.length}`);
  assert.equal((await part.arrayBuffer()).byteLength, 100);

  alice.close();
  bob.close();

  // History is still there after a full restart.
  await app.close();
  await startApp();
  const carol = new Client();
  await carol.opened;
  carol.send({ t: 'join', room: 'family', user: 'Carol' });
  const later = await carol.next((d) => d.t === 'joined');
  assert.deepEqual(later.messages.map((m) => m.kind), ['text', 'image', 'video']);
  const res = await fetch(base + '/api/rooms/family/messages');
  assert.equal((await res.json()).messages.length, 3);
  carol.close();
});

test('uploads that are not images or videos are refused', async () => {
  const svg = await fetch(base + '/api/upload', { method: 'POST', body: '<svg onload="alert(1)"></svg>', headers: { 'Content-Type': 'image/svg+xml' } });
  assert.equal(svg.status, 415);
  const big = await fetch(base + '/api/upload', { method: 'POST', body: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]) });
  assert.equal(big.status, 413);
});

test('a media message must point at an uploaded file', async () => {
  const c = new Client();
  await c.opened;
  c.send({ t: 'join', room: 'x', user: 'Mallory' });
  await c.next((d) => d.t === 'joined');
  c.send({ t: 'media', url: 'https://evil.example/x.png' });
  const err = await c.next((d) => d.t === 'error');
  assert.match(err.error, /not found/);
  c.send({ t: 'media', url: '/media/../../etc/passwd' });
  await c.next((d) => d.t === 'error');
  c.close();
});

test('older history pages load over the socket', async () => {
  for (let i = 0; i < 60; i++) await app.store.append({ room: 'busy', user: 'bot', kind: 'text', text: `n${i}` });
  const c = new Client();
  await c.opened;
  c.send({ t: 'join', room: 'busy', user: 'Reader' });
  const joined = await c.next((d) => d.t === 'joined');
  assert.equal(joined.messages.length, 50);
  assert.equal(joined.hasMore, true);
  c.send({ t: 'history', before: joined.messages[0].id });
  const older = await c.next((d) => d.t === 'history');
  assert.equal(older.messages.length, 10);
  assert.equal(older.hasMore, false);
  assert.equal(older.messages[0].text, 'n0');
  c.close();
});

test('bad names and rooms are refused', async () => {
  const c = new Client();
  await c.opened;
  c.send({ t: 'join', room: '../etc', user: 'x' });
  assert.match((await c.next((d) => d.t === 'error')).error, /Room names/);
  c.send({ t: 'join', room: 'ok', user: '   ' });
  assert.match((await c.next((d) => d.t === 'error')).error, /name/);
  c.close();
});
