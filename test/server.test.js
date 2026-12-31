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
const PW = 'open sesame';
let base;
let dataDir;
const pushed = [];

async function startApp() {
  const config = loadConfig({ dataDir, port: 0, host: '127.0.0.1', publicOrigin: '', maxImageBytes: 1024 * 1024, maxVideoBytes: 2 * 1024 * 1024, pushSend: async (sub, payload) => (pushed.push({ user: sub.user, payload: JSON.parse(payload) }), 201) });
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

test('serves Android asset links for the app', async () => {
  const res = await fetch(base + '/.well-known/assetlinks.json');
  assert.equal(res.status, 200);
  const [link] = await res.json();
  assert.equal(link.target.package_name, 'in.techswitch.yomate');
  assert.match(link.target.sha256_cert_fingerprints[0], /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
});

test('text, image and video messages reach everyone in the room and are saved', async () => {
  const alice = new Client();
  const bob = new Client();
  await Promise.all([alice.opened, bob.opened]);

  alice.send({ t: 'join', room: 'family', user: 'Alice', password: PW });
  const joined = await alice.next((d) => d.t === 'joined');
  assert.deepEqual(joined.messages, []);
  bob.send({ t: 'join', room: 'family', user: 'Bob', password: PW });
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
  carol.send({ t: 'join', room: 'family', user: 'Carol', password: PW });
  const later = await carol.next((d) => d.t === 'joined');
  assert.equal(later.created, false); // the room password survived the restart
  assert.deepEqual(later.messages.map((m) => m.kind), ['text', 'image', 'video']);
  const res = await fetch(base + '/api/rooms/family/messages', { headers: { 'X-Room-Password': PW } });
  assert.equal((await res.json()).messages.length, 3);
  assert.equal((await fetch(base + '/api/rooms/family/messages')).status, 401);
  assert.equal((await fetch(base + '/api/rooms/family/messages', { headers: { 'X-Room-Password': 'guess' } })).status, 401);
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
  c.send({ t: 'join', room: 'x', user: 'Mallory', password: PW });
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
  c.send({ t: 'join', room: 'busy', user: 'Reader', password: PW });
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

test('rooms need their password', async () => {
  const owner = new Client();
  await owner.opened;
  owner.send({ t: 'join', room: 'locked', user: 'Sunny' });
  assert.equal((await owner.next((d) => d.t === 'error')).code, 'need-password');
  owner.send({ t: 'join', room: 'locked', user: 'Sunny', password: 'abc' });
  assert.equal((await owner.next((d) => d.t === 'error')).code, 'need-password');
  owner.send({ t: 'join', room: 'locked', user: 'Sunny', password: 'family-2026' });
  const made = await owner.next((d) => d.t === 'joined');
  assert.equal(made.created, true);
  owner.send({ t: 'msg', text: 'private' });
  await owner.next((d) => d.t === 'message');

  const stranger = new Client();
  await stranger.opened;
  stranger.send({ t: 'join', room: 'locked', user: 'Stranger' });
  assert.equal((await stranger.next((d) => d.t === 'error')).code, 'bad-password');
  stranger.send({ t: 'join', room: 'locked', user: 'Stranger', password: 'family-2025' });
  assert.equal((await stranger.next((d) => d.t === 'error')).code, 'bad-password');
  // A refused socket gets nothing from the room.
  owner.send({ t: 'msg', text: 'still private' });
  await owner.next((d) => d.t === 'message');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!stranger.inbox.some((d) => d.t === 'message' || d.t === 'presence'));

  const friend = new Client();
  await friend.opened;
  friend.send({ t: 'join', room: 'locked', user: 'Friend', password: 'family-2026' });
  const joined = await friend.next((d) => d.t === 'joined');
  assert.equal(joined.created, false);
  assert.deepEqual(joined.messages.map((m) => m.text), ['private', 'still private']);

  // Guessing slows down after 10 wrong tries.
  let code;
  for (let i = 0; i < 12; i++) {
    stranger.send({ t: 'join', room: 'locked', user: 'Stranger', password: `guess-${i}` });
    code = (await stranger.next((d) => d.t === 'error')).code;
  }
  assert.equal(code, 'too-many');
  for (const c of [owner, stranger, friend]) c.close();
});

test('bad names and rooms are refused', async () => {
  const c = new Client();
  await c.opened;
  c.send({ t: 'join', room: '../etc', user: 'x', password: PW });
  assert.match((await c.next((d) => d.t === 'error')).error, /Room names/);
  c.send({ t: 'join', room: 'ok', user: '   ', password: PW });
  assert.match((await c.next((d) => d.t === 'error')).error, /name/);
  c.close();
});

test('app files are served for installing', async () => {
  const manifest = await fetch(base + '/manifest.webmanifest');
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  const m = await manifest.json();
  assert.equal(m.display, 'standalone');
  assert.ok(m.share_target);
  for (const icon of m.icons) assert.equal((await fetch(base + icon.src)).status, 200);
  assert.equal((await fetch(base + '/sw.js')).status, 200);
});

test('push: subscribers in the room get a notification, the sender does not', async () => {
  const { publicKey } = await (await fetch(base + '/api/push/key')).json();
  assert.equal(Buffer.from(publicKey, 'base64url').length, 65);
  const keys = { p256dh: publicKey, auth: Buffer.alloc(16, 7).toString('base64url') };
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const c = new Client();
  await c.opened;
  c.send({ t: 'join', room: 'push', user: 'Dan', password: PW });
  await c.next((d) => d.t === 'joined');

  for (const user of ['Dan', 'Eve']) {
    const res = await post('/api/push/subscribe', { subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${user}`, keys }, room: 'push', user, password: PW });
    assert.equal(res.status, 201);
  }
  const stranger = await post('/api/push/subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/Zed', keys }, room: 'push', user: 'Zed', password: 'wrong pass' });
  assert.equal(stranger.status, 401);
  const bad = await post('/api/push/subscribe', { subscription: { endpoint: 'http://127.0.0.1:22/', keys }, room: 'push', user: 'X', password: PW });
  assert.equal(bad.status, 400);
  const status = await (await post('/api/push/status', { endpoint: 'https://fcm.googleapis.com/fcm/send/Eve', room: 'push', password: PW })).json();
  assert.equal(status.subscribed, true);
  pushed.length = 0;
  c.send({ t: 'msg', text: 'ping' });
  await c.next((d) => d.t === 'message');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(pushed.map((p) => p.user), ['Eve']);
  assert.equal(pushed[0].payload.title, 'Dan in #push');
  assert.equal(pushed[0].payload.body, 'ping');

  await post('/api/push/unsubscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/Eve', room: 'push' });
  pushed.length = 0;
  c.send({ t: 'msg', text: 'again' });
  await c.next((d) => d.t === 'message');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pushed.length, 0);
  c.close();
});

test('voice messages: audio uploads are stored and sent as audio', async () => {
  const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(3000, 3)]);
  const up = await fetch(base + '/api/upload?type=voice', { method: 'POST', body: WEBM, headers: { 'Content-Type': 'audio/webm' } });
  assert.equal(up.status, 201);
  const info = await up.json();
  assert.equal(info.mime, 'audio/webm');
  assert.equal(info.kind, 'audio');
  assert.match(info.url, /\.weba$/);
  const png = await fetch(base + '/api/upload?type=voice', { method: 'POST', body: PNG });
  assert.equal(png.status, 415, 'pictures are not voice messages');

  const c = new Client();
  await c.opened;
  c.send({ t: 'join', room: 'voicemsg', user: 'Sunny', password: PW });
  await c.next((d) => d.t === 'joined');
  c.send({ t: 'media', url: info.url, name: 'Voice message' });
  const msg = await c.next((d) => d.t === 'message');
  assert.equal(msg.message.kind, 'audio');
  assert.equal((await fetch(base + info.url)).headers.get('content-type'), 'audio/webm');
  c.close();
});

test('voice chat: join, signal relay, and leave on disconnect', async () => {
  const ice = await (await fetch(base + '/api/voice/ice')).json();
  assert.ok(ice.iceServers.length >= 1);

  const a = new Client();
  const b = new Client();
  const c = new Client();
  await Promise.all([a.opened, b.opened, c.opened]);
  for (const [cl, user] of [[a, 'Sunny'], [b, 'Priya'], [c, 'Ravi']]) {
    cl.send({ t: 'join', room: 'call', user, password: PW });
    await cl.next((d) => d.t === 'joined');
  }

  a.send({ t: 'voice-join' });
  const aJoined = await a.next((d) => d.t === 'voice-joined');
  assert.deepEqual(aJoined.peers, []);
  const seen = await c.next((d) => d.t === 'voice-state');
  assert.deepEqual(seen.participants.map((p) => p.user), ['Sunny'], 'people not in the call see who is in it');

  b.send({ t: 'voice-join' });
  const bJoined = await b.next((d) => d.t === 'voice-joined');
  assert.deepEqual(bJoined.peers, [{ id: aJoined.you, user: 'Sunny' }]);

  b.send({ t: 'voice-signal', to: aJoined.you, data: { sdp: { type: 'offer', sdp: 'v=0 test' }, evil: 1 } });
  const relayed = await a.next((d) => d.t === 'voice-signal');
  assert.equal(relayed.from, bJoined.you);
  assert.equal(relayed.user, 'Priya');
  assert.deepEqual(relayed.data, { sdp: { type: 'offer', sdp: 'v=0 test' } });

  // Ravi is not in the call: signals to or from him go nowhere.
  c.send({ t: 'voice-signal', to: aJoined.you, data: { sdp: { type: 'offer', sdp: 'x' } } });

  b.close();
  const after = await a.next((d) => d.t === 'voice-state' && d.participants.length === 1);
  assert.deepEqual(after.participants.map((p) => p.user), ['Sunny']);
  assert.ok(!a.inbox.some((d) => d.t === 'voice-signal'), 'no signal from Ravi');
  a.close();
  c.close();
});
