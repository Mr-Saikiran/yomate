// Check a running Yomate (Node or Cloudflare) from outside.
//   node scripts/smoke.mjs https://chat.techswitch.in
import assert from 'node:assert/strict';

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const room = `smoke-${Date.now().toString(36)}`;
const headers = { Origin: base };
const password = `pw-${Math.random().toString(36).slice(2)}`;

function client(user) {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?room=${room}`);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (e) => {
    const d = JSON.parse(e.data);
    const i = waiters.findIndex((w) => w.match(d));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(d);
    else inbox.push(d);
  };
  const next = (match) => {
    const i = inbox.findIndex(match);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${user}: timed out`)), 10000);
      waiters.push({ match, resolve: (d) => (clearTimeout(t), resolve(d)) });
    });
  };
  const opened = new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  return { ws, next, send: (o) => ws.send(JSON.stringify(o)), join: async () => (await opened, ws.send(JSON.stringify({ t: 'join', room, user, password })), next((d) => d.t === 'joined')) };
}

const step = async (name, fn) => {
  await fn();
  console.log(`ok - ${name}`);
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 1)]);
const MP4 = Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0', 'latin1'), Buffer.alloc(200000, 2)]);

await step('home page and app files', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal((await fetch(base + '/manifest.webmanifest')).status, 200);
  assert.equal((await fetch(base + '/sw.js')).status, 200);
});

const a = client('SmokeA');
const b = client('SmokeB');
await step('two people join a room', async () => {
  await a.join();
  await b.join();
  await a.next((d) => d.t === 'presence' && d.online.length === 2);
});

await step('text message', async () => {
  a.send({ t: 'msg', text: 'hello from smoke test' });
  assert.equal((await b.next((d) => d.t === 'message')).message.text, 'hello from smoke test');
});

let video;
await step('photo and video upload and messages', async () => {
  const img = await (await fetch(base + '/api/upload', { method: 'POST', body: PNG, headers })).json();
  assert.equal(img.mime, 'image/png');
  b.send({ t: 'media', url: img.url, name: 'p.png', text: 'pic' });
  assert.equal((await a.next((d) => d.t === 'message' && d.message.kind === 'image')).message.media.url, img.url);
  video = await (await fetch(base + '/api/upload', { method: 'POST', body: MP4, headers })).json();
  assert.equal(video.mime, 'video/mp4');
  a.send({ t: 'media', url: video.url, name: 'v.mp4' });
  assert.equal((await b.next((d) => d.t === 'message' && d.message.kind === 'video')).message.media.size, MP4.length);
});

await step('video range request', async () => {
  const res = await fetch(base + video.url, { headers: { Range: 'bytes=100-199' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 100-199/${MP4.length}`);
  assert.equal((await res.arrayBuffer()).byteLength, 100);
});

await step('bad files are refused', async () => {
  const res = await fetch(base + '/api/upload', { method: 'POST', body: '<svg onload=alert(1)>', headers });
  assert.equal(res.status, 415);
  a.send({ t: 'media', url: '/media/../../etc/passwd' });
  await a.next((d) => d.t === 'error');
});

a.ws.close();
b.ws.close();

await step('history is saved', async () => {
  const c = client('SmokeC');
  const joined = await c.join();
  assert.deepEqual(joined.messages.map((m) => m.kind), ['text', 'image', 'video']);
  const res = await (await fetch(`${base}/api/rooms/${room}/messages`, { headers: { 'X-Room-Password': password } })).json();
  assert.equal(res.messages.length, 3);
  c.ws.close();
});

await step('room is locked to its password', async () => {
  assert.equal((await fetch(`${base}/api/rooms/${room}/messages`)).status, 401);
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?room=${room}`);
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  const reply = new Promise((resolve) => (ws.onmessage = (e) => resolve(JSON.parse(e.data))));
  ws.send(JSON.stringify({ t: 'join', room, user: 'Stranger', password: 'not-the-password' }));
  assert.equal((await reply).code, 'bad-password');
  ws.close();
});

await step('push key is available', async () => {
  const { publicKey } = await (await fetch(base + '/api/push/key')).json();
  assert.equal(Buffer.from(publicKey, 'base64url').length, 65);
});

console.log(`all checks passed (room #${room})`);
process.exit(0);
