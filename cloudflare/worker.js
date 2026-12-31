// Yomate on Cloudflare.
//
//   Worker             routes requests, checks uploads, serves files back
//   ChatRoom (DO)      one Durable Object per room: live WebSockets, the room's
//                      history in SQLite, and its push subscriptions
//   MediaFile (DO)     one Durable Object per photo or video, stored in SQLite
//                      in 1 MB chunks (no R2 needed)
//   Static assets      public/ (the web app)
//
// The browser talks the same protocol as with the Node server (src/chat.js).

import { DurableObject } from 'cloudflare:workers';
import { cleanName, cleanRoom } from '../src/chat.js';
import { TYPES, MEDIA_NAME, sniff, parseRange, storedExtension, limitFor, UPLOAD_ERROR, VOICE_ERROR } from '../src/filetypes.js';
import { MAX_VOICE, cleanSignal, iceServers, newPeerId } from '../src/voice.js';
import { isPushEndpoint, notificationFor } from '../src/pushrules.js';
import { sendPush, b64urlDecode } from './webpush.js';
import { ASSET_LINKS } from '../src/assetlinks.js';
import { GuessLimiter, checkRoomPassword, verifyRoomPassword } from '../src/roompass.js';

const MAX_TEXT = 4000;
const MAX_CAPTION = 1000;
const PAGE = 50;

// ---------------------------------------------------------------- Worker

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/ws') return await openSocket(request, env, url);
      if (path === '/api/upload') return await upload(request, env, url.searchParams.get('type') === 'voice');
      if (path.startsWith('/media/') && (request.method === 'GET' || request.method === 'HEAD')) return await serveMedia(request, env, path.slice(7));
      if (path === '/api/voice/ice' && request.method === 'GET') return json(200, { iceServers: iceServers(env.ICE_SERVERS) });
      if (path === '/api/push/key' && request.method === 'GET') {
        return env.VAPID_PUBLIC_KEY ? json(200, { publicKey: env.VAPID_PUBLIC_KEY }) : json(503, { error: 'Notifications are not set up on this server' });
      }
      if (path.startsWith('/api/push/') && request.method === 'POST') return await pushApi(request, env, path.slice(10));
      const history = /^\/api\/rooms\/([^/]+)\/messages$/.exec(path);
      if (history && request.method === 'GET') {
        const room = cleanRoom(decodeURIComponent(history[1]));
        if (!room) return json(400, { error: 'Bad room name' });
        if (!(await roomStub(env, room).authorized(room, request.headers.get('X-Room-Password')))) return json(401, { error: 'Wrong room password' });
        const before = Number(url.searchParams.get('before')) || 0;
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || PAGE));
        return json(200, await roomStub(env, room).history(room, before, limit));
      }
      if (path === '/share-target') return new Response(null, { status: 303, headers: { Location: '/' } });
      if (path === '/healthz') return json(200, { ok: true });
      if (path === '/.well-known/assetlinks.json') return json(200, ASSET_LINKS);
      return json(404, { error: 'Not found' });
    } catch (err) {
      console.error(err);
      return json(err.status || 500, { error: err.status ? err.message : 'Server error' });
    }
  },
};

function roomStub(env, room) {
  return env.ROOMS.get(env.ROOMS.idFromName(room));
}

function originAllowed(request, env) {
  const origin = request.headers.get('Origin');
  return !env.PUBLIC_ORIGIN || !origin || origin === env.PUBLIC_ORIGIN;
}

async function openSocket(request, env, url) {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json(426, { error: 'Expected a WebSocket' });
  if (!originAllowed(request, env)) return json(403, { error: 'Forbidden' });
  const room = cleanRoom(url.searchParams.get('room') || '');
  if (!room) return json(400, { error: 'Add ?room=<name>' });
  return roomStub(env, room).fetch(new Request(`https://room/ws?room=${room}`, request));
}

async function pushApi(request, env, action) {
  if (!originAllowed(request, env)) return json(403, { error: 'Forbidden' });
  const body = await readJson(request);
  if (!body) return json(400, { error: 'Bad JSON' });
  const room = cleanRoom(body.room || '');
  if (action === 'unsubscribe') {
    if (room && typeof body.endpoint === 'string') await roomStub(env, room).unsubscribe(body.endpoint);
    return json(200, { ok: true });
  }
  if (!room) return json(400, { error: 'Bad room name' });
  if (!(await roomStub(env, room).authorized(room, body.password))) return json(401, { error: 'Wrong room password' });
  if (action === 'status') return json(200, { subscribed: await roomStub(env, room).isSubscribed(String(body.endpoint || '')) });
  if (action === 'subscribe') {
    const user = cleanName(body.user);
    if (!user) return json(400, { error: 'Bad name' });
    const error = checkSubscription(body.subscription);
    if (error) return json(400, { error });
    await roomStub(env, room).subscribe(body.subscription, user);
    return json(201, { ok: true });
  }
  return json(404, { error: 'Not found' });
}

function checkSubscription(sub) {
  if (!isPushEndpoint(sub?.endpoint)) return 'Unknown push service';
  const { p256dh, auth } = sub.keys || {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return 'Missing keys';
  try {
    if (b64urlDecode(p256dh).length !== 65 || b64urlDecode(auth).length !== 16) return 'Bad keys';
  } catch {
    return 'Bad keys';
  }
  return null;
}

// ---------------------------------------------------------------- media

const uploadsByIp = new Map(); // per isolate, a soft limit

async function upload(request, env, voice) {
  if (request.method !== 'POST') return json(405, { error: 'Use POST' });
  if (!originAllowed(request, env)) return json(403, { error: 'Forbidden' });

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const now = Date.now();
  let entry = uploadsByIp.get(ip);
  if (!entry || entry.resetAt < now) uploadsByIp.set(ip, (entry = { count: 0, resetAt: now + 60000 }));
  if (++entry.count > 30) return json(429, { error: 'Too many uploads. Wait a minute.' });
  if (uploadsByIp.size > 5000) uploadsByIp.clear();

  const size = Number(request.headers.get('Content-Length'));
  if (!Number.isInteger(size) || size <= 0) return json(411, { error: 'Content-Length is required' });
  const limits = { image: mb(env.MAX_IMAGE_MB, 15), video: mb(env.MAX_VIDEO_MB, 95), audio: mb(env.MAX_AUDIO_MB, 10) };
  if (size > (voice ? limits.audio : Math.max(limits.image, limits.video, limits.audio))) return json(413, { error: 'File is too large' });

  // Read the first bytes to find the real file type.
  const reader = request.body.getReader();
  const chunks = [];
  let have = 0;
  while (have < 16) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    have += value.length;
  }
  const head = new Uint8Array(have);
  let at = 0;
  for (const c of chunks) {
    head.set(c, at);
    at += c.length;
  }
  const ext = storedExtension(sniff(head), voice);
  if (!ext) {
    reader.cancel().catch(() => {});
    return json(415, { error: voice ? VOICE_ERROR : UPLOAD_ERROR });
  }
  const type = TYPES[ext];
  if (size > limitFor(type.kind, limits)) {
    reader.cancel().catch(() => {});
    return json(413, { error: 'File is too large' });
  }

  const rest = new ReadableStream({
    start(controller) {
      controller.enqueue(head);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      return reader.cancel();
    },
  });
  const file = `${randomHex(16)}.${ext}`;
  const res = await mediaStub(env, file).fetch('https://media/put', {
    method: 'PUT',
    headers: { 'X-Size': String(size), 'X-Mime': type.mime },
    body: rest,
  });
  if (res.status !== 201) return json(400, { error: 'Upload was not complete. Try again.' });
  return json(201, { file, url: `/media/${file}`, mime: type.mime, kind: type.kind, size });
}

function mediaStub(env, file) {
  return env.MEDIA.get(env.MEDIA.idFromName(file));
}

async function serveMedia(request, env, file) {
  if (!MEDIA_NAME.test(file)) return new Response('404', { status: 404 });
  const stub = mediaStub(env, file);
  const meta = await stub.info();
  if (!meta) return new Response('404', { status: 404 });
  const type = TYPES[file.split('.').pop()];
  const headers = new Headers({
    'Content-Type': type.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Disposition': 'inline',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    ETag: `"${file}"`,
  });
  const range = parseRange(request.headers.get('Range'), meta.size);
  if (range === 'invalid') {
    headers.set('Content-Range', `bytes */${meta.size}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = range || { start: 0, end: meta.size - 1 };
  headers.set('Content-Length', String(end - start + 1));
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${meta.size}`);
  const status = range ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  const res = await stub.fetch(`https://media/get?start=${start}&end=${end}`);
  return new Response(res.body, { status, headers });
}

// ---------------------------------------------------------------- MediaFile

const CHUNK = 1024 * 1024; // SQLite values in Durable Objects can be up to 2 MB

export class MediaFile extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  ready() {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
  }

  // { size, mime } or null. Never creates storage.
  info() {
    if (!this.ready()) return null;
    const row = this.sql.exec('SELECT size, mime FROM meta WHERE complete = 1').toArray()[0];
    return row ? { size: row.size, mime: row.mime } : null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'PUT') return this.put(request);
    const meta = this.info();
    if (!meta) return new Response(null, { status: 404 });
    const start = Number(url.searchParams.get('start'));
    const end = Number(url.searchParams.get('end'));
    const first = Math.floor(start / CHUNK);
    const last = Math.floor(end / CHUNK);
    let i = first;
    const sql = this.sql;
    const body = new ReadableStream({
      pull(controller) {
        if (i > last) return controller.close();
        const row = sql.exec('SELECT data FROM chunks WHERE i = ?', i).one();
        const bytes = new Uint8Array(row.data);
        const from = i === first ? start - i * CHUNK : 0;
        const to = i === last ? end - i * CHUNK + 1 : bytes.length;
        controller.enqueue(bytes.slice(from, to));
        i++;
      },
    });
    return new Response(body);
  }

  async put(request) {
    const size = Number(request.headers.get('X-Size'));
    const mime = request.headers.get('X-Mime') || 'application/octet-stream';
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (size INTEGER, mime TEXT, complete INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS chunks (i INTEGER PRIMARY KEY, data BLOB)');
    if (this.info()) return new Response(null, { status: 409 });
    this.sql.exec('DELETE FROM chunks');

    const reader = request.body.getReader();
    const buf = new Uint8Array(CHUNK);
    let fill = 0;
    let index = 0;
    let total = 0;
    const flush = () => {
      this.sql.exec('INSERT INTO chunks (i, data) VALUES (?, ?)', index++, buf.slice(0, fill).buffer);
      fill = 0;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > size) {
        reader.cancel().catch(() => {});
        this.sql.exec('DELETE FROM chunks');
        return new Response(null, { status: 400 });
      }
      let off = 0;
      while (off < value.length) {
        const n = Math.min(CHUNK - fill, value.length - off);
        buf.set(value.subarray(off, off + n), fill);
        fill += n;
        off += n;
        if (fill === CHUNK) flush();
      }
    }
    if (fill) flush();
    if (total !== size) {
      this.sql.exec('DELETE FROM chunks');
      return new Response(null, { status: 400 });
    }
    this.sql.exec('INSERT INTO meta (size, mime, complete) VALUES (?, ?, 1)', size, mime);
    return new Response(null, { status: 201 });
  }
}

// ---------------------------------------------------------------- ChatRoom

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      user TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      media TEXT
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS room_key (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      iterations INTEGER NOT NULL
    )`);
    this.guesses = new GuessLimiter();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user TEXT NOT NULL
    )`);
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    this.limits = new Map(); // ws -> { tokens, last, lastTyping }
  }

  async fetch(request) {
    const room = new URL(request.url).searchParams.get('room');
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ room, user: null, id: newPeerId(), voice: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') return ws.close(1003, 'Binary messages are not supported');
    if (raw.length > 64 * 1024) return ws.close(1009, 'Message too big');
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return this.send(ws, { t: 'error', error: 'Bad JSON' });
    }
    if (!data || typeof data !== 'object') return;
    const info = ws.deserializeAttachment();
    try {
      if (data.t === 'join') return await this.join(ws, info, data);
      if (data.t === 'ping') return this.send(ws, { t: 'pong' });
      if (!info.user) return this.send(ws, { t: 'error', error: 'Join a room first' });
      if (data.t === 'msg') return await this.text(ws, info, data);
      if (data.t === 'media') return await this.mediaMessage(ws, info, data);
      if (data.t === 'history') return this.olderPage(ws, info, data);
      if (data.t === 'typing') return this.typing(ws, info);
      if (data.t === 'voice-join') return this.voiceJoin(ws, info);
      if (data.t === 'voice-leave') return this.voiceLeave(ws, info);
      if (data.t === 'voice-signal') return this.voiceSignal(ws, info, data);
      this.send(ws, { t: 'error', error: 'Unknown message type' });
    } catch (err) {
      console.error(err);
      this.send(ws, { t: 'error', error: 'Server error' });
    }
  }

  async webSocketClose(ws, code) {
    this.limits.delete(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {}
    this.gone(ws);
  }

  async webSocketError(ws) {
    this.limits.delete(ws);
    this.gone(ws);
  }

  gone(ws) {
    const info = ws.deserializeAttachment() || {};
    this.broadcast({ t: 'presence', online: this.online(ws) }, ws);
    if (info.voice) this.broadcast({ t: 'voice-state', participants: this.voiceParticipants(ws) }, ws);
  }

  // ---- live voice chat (see src/voice.js)

  voiceParticipants(except) {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const info = ws.deserializeAttachment();
      if (info?.voice && info.user) out.push({ id: info.id, user: info.user });
    }
    return out;
  }

  voiceJoin(ws, info) {
    const peers = this.voiceParticipants(ws);
    if (!info.voice && peers.length >= MAX_VOICE) return this.send(ws, { t: 'error', error: `Voice chat is full (${MAX_VOICE} people)` });
    ws.serializeAttachment({ ...info, voice: true });
    this.send(ws, { t: 'voice-joined', you: info.id, peers });
    this.broadcast({ t: 'voice-state', participants: this.voiceParticipants() });
  }

  voiceLeave(ws, info) {
    if (!info.voice) return;
    ws.serializeAttachment({ ...info, voice: false });
    this.broadcast({ t: 'voice-state', participants: this.voiceParticipants() });
  }

  voiceSignal(ws, info, data) {
    if (!info.voice) return;
    const signal = cleanSignal(data.data);
    if (!signal || typeof data.to !== 'string') return;
    for (const other of this.ctx.getWebSockets()) {
      const o = other.deserializeAttachment();
      if (o?.id === data.to && o.voice) return this.send(other, { t: 'voice-signal', from: info.id, user: info.user, data: signal });
    }
  }

  // ---- protocol

  async join(ws, info, data) {
    const room = cleanRoom(data.room);
    const user = cleanName(data.user);
    if (!room) return this.send(ws, { t: 'error', error: 'Room names use a-z, 0-9, - and _ (max 32)' });
    if (!user) return this.send(ws, { t: 'error', error: 'Pick a name of 1 to 32 characters' });
    if (room !== info.room) return this.send(ws, { t: 'error', error: 'Reconnect to switch rooms' });
    const check = await checkRoomPassword({
      room,
      password: data.password,
      getKey: () => this.roomKey(),
      setKey: (record) => this.setRoomKey(record),
      limiter: this.guesses,
    });
    if (!check.ok) return this.send(ws, { t: 'error', code: check.code, error: check.error });
    ws.serializeAttachment({ ...info, room, user });
    const { messages, hasMore } = this.history(room, 0, PAGE);
    const online = this.online();
    this.send(ws, { t: 'joined', room, user, messages, hasMore, online, voice: this.voiceParticipants(), created: check.created });
    this.broadcast({ t: 'presence', online });
  }

  async text(ws, info, data) {
    if (!this.take(ws)) return this.send(ws, { t: 'error', error: 'Slow down a little' });
    const text = cleanText(data.text, MAX_TEXT);
    if (text === null) return this.send(ws, { t: 'error', error: `Messages can be up to ${MAX_TEXT} characters` });
    if (!text) return;
    await this.publish(info, { kind: 'text', text }, data.cid);
  }

  async mediaMessage(ws, info, data) {
    if (!this.take(ws)) return this.send(ws, { t: 'error', error: 'Slow down a little' });
    const text = cleanText(data.text, MAX_CAPTION);
    if (text === null) return this.send(ws, { t: 'error', error: `Captions can be up to ${MAX_CAPTION} characters` });
    const url = typeof data.url === 'string' ? data.url : '';
    const file = url.startsWith('/media/') ? url.slice(7) : '';
    const meta = MEDIA_NAME.test(file) ? await mediaStub(this.env, file).info() : null;
    if (!meta) return this.send(ws, { t: 'error', error: 'That file was not found. Upload it again.' });
    const type = TYPES[file.split('.').pop()];
    const name = typeof data.name === 'string' ? data.name.replace(/[\u0000-\u001f\u007f/\\]/g, '').slice(0, 120) : '';
    await this.publish(info, { kind: type.kind, text, media: { url, mime: type.mime, size: meta.size, name } }, data.cid);
  }

  async publish(info, { kind, text, media }, cid) {
    const ts = Date.now();
    const { id } = this.sql
      .exec('INSERT INTO messages (ts, user, kind, text, media) VALUES (?, ?, ?, ?, ?) RETURNING id', ts, info.user, kind, text, media ? JSON.stringify(media) : null)
      .one();
    const message = { id, ts, room: info.room, user: info.user, kind, text, ...(media ? { media } : {}) };
    this.broadcast({ t: 'message', message, cid: typeof cid === 'string' && /^[\w-]{1,40}$/.test(cid) ? cid : undefined });
    await this.notify(message);
  }

  olderPage(ws, info, data) {
    const before = Number(data.before);
    if (!Number.isInteger(before) || before < 1) return;
    this.send(ws, { t: 'history', ...this.history(info.room, before, PAGE) });
  }

  typing(ws, info) {
    const state = this.limit(ws);
    const now = Date.now();
    if (now - state.lastTyping < 2000) return;
    state.lastTyping = now;
    this.broadcast({ t: 'typing', user: info.user }, ws);
  }

  // ---- room password (see src/roompass.js)

  roomKey() {
    return this.sql.exec('SELECT salt, hash, iterations FROM room_key WHERE id = 1').toArray()[0] || null;
  }

  setRoomKey(record) {
    this.sql.exec('INSERT OR IGNORE INTO room_key (id, salt, hash, iterations) VALUES (1, ?, ?, ?)', record.salt, record.hash, record.iterations);
    const stored = this.roomKey();
    return stored.hash === record.hash && stored.salt === record.salt ? record : stored;
  }

  // RPC: does this password open the room? Never creates one.
  authorized(room, password) {
    return verifyRoomPassword({ room, password, getKey: () => this.roomKey(), limiter: this.guesses });
  }

  // ---- storage (also called over RPC by the Worker)

  history(room, before, limit) {
    const rows = before
      ? this.sql.exec('SELECT * FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?', before, limit + 1).toArray()
      : this.sql.exec('SELECT * FROM messages ORDER BY id DESC LIMIT ?', limit + 1).toArray();
    const hasMore = rows.length > limit;
    const messages = rows
      .slice(0, limit)
      .reverse()
      .map((r) => ({ id: r.id, ts: r.ts, room, user: r.user, kind: r.kind, text: r.text, ...(r.media ? { media: JSON.parse(r.media) } : {}) }));
    return { messages, hasMore };
  }

  subscribe(subscription, user) {
    this.sql.exec(
      'INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, user) VALUES (?, ?, ?, ?)',
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
      user,
    );
  }

  unsubscribe(endpoint) {
    this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', endpoint);
  }

  isSubscribed(endpoint) {
    return this.sql.exec('SELECT 1 FROM push_subs WHERE endpoint = ?', endpoint).toArray().length > 0;
  }

  async notify(message) {
    if (!this.env.VAPID_PRIVATE_JWK || !this.env.VAPID_PUBLIC_KEY) return;
    const subs = this.sql.exec('SELECT * FROM push_subs WHERE user != ?', message.user).toArray();
    if (!subs.length) return;
    const keys = { privateJwk: JSON.parse(this.env.VAPID_PRIVATE_JWK), publicKey: this.env.VAPID_PUBLIC_KEY };
    const subject = this.env.VAPID_SUBJECT || 'mailto:admin@techswitch.in';
    const payload = JSON.stringify(notificationFor(message));
    await Promise.all(
      subs.map(async (s) => {
        try {
          const status = await sendPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, keys, subject);
          if (status === 404 || status === 410) this.unsubscribe(s.endpoint);
        } catch (err) {
          console.error('push failed', err.message);
        }
      }),
    );
  }

  // ---- helpers

  online(except) {
    const names = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const info = ws.deserializeAttachment();
      if (info?.user) names.add(info.user);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  limit(ws) {
    let state = this.limits.get(ws);
    if (!state) this.limits.set(ws, (state = { tokens: 10, last: Date.now(), lastTyping: 0 }));
    return state;
  }

  // Token bucket: 10 messages at once, then 2 per second.
  take(ws) {
    const state = this.limit(ws);
    const now = Date.now();
    state.tokens = Math.min(10, state.tokens + ((now - state.last) / 1000) * 2);
    state.last = now;
    if (state.tokens < 1) return false;
    state.tokens -= 1;
    return true;
  }

  send(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }

  broadcast(payload, except) {
    const text = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || !ws.deserializeAttachment()?.user) continue;
      try {
        ws.send(text);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------- utils

function cleanText(value, max) {
  if (value == null) return '';
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return text.length > max ? null : text;
}

function mb(value, fallback) {
  return Math.round(Number(value || fallback) * 1024 * 1024);
}

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 16 * 1024) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}
