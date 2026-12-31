// Chat rooms: who is in which room, and what to do with each message.
//
// Client -> server messages (JSON over WebSocket):
//   { t: 'join',    room, user, password }   (see src/roompass.js)
//   { t: 'msg',     text, cid }
//   { t: 'media',   url, name, text, cid }   (url comes from POST /api/upload)
//   { t: 'history', before }
//   { t: 'typing' }
//   { t: 'ping' }                             (keep-alive, answered with { t: 'pong' })
//
// The socket URL is /ws?room=<room>. The Node server reads the room from
// 'join'; the Cloudflare version needs it in the URL.
//
// Server -> client messages:
//   { t: 'joined',   room, user, messages, hasMore, online, created }
//   { t: 'message',  message, cid }
//   { t: 'history',  messages, hasMore }
//   { t: 'presence', online }
//   { t: 'typing',   user }
//   { t: 'error',    error, code }   (code is set when a join is refused)

import { MAX_VOICE, cleanSignal, newPeerId } from './voice.js';
import { GuessLimiter, checkRoomPassword, verifyRoomPassword } from './roompass.js';

export const ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_TEXT = 4000;
const MAX_NAME = 32;

export function cleanName(value) {
  if (typeof value !== 'string') return null;
  // Remove control characters and collapse spaces.
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_NAME) return null;
  return name;
}

export function cleanRoom(value) {
  if (typeof value !== 'string') return null;
  const room = value.trim().toLowerCase();
  return ROOM_RE.test(room) ? room : null;
}

function cleanText(value, max) {
  if (value == null) return '';
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return text.length > max ? null : text;
}

function cleanFileName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f/\\]/g, '').slice(0, 120);
}

// Token bucket: `burst` messages at once, then `perSecond`.
class RateLimiter {
  constructor(burst, perSecond) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.tokens = burst;
    this.last = Date.now();
  }
  take() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSecond);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export class ChatHub {
  constructor({ store, media, keys, pageSize = 50, onMessage = () => {} }) {
    this.store = store;
    this.keys = keys;
    this.guesses = new GuessLimiter();
    this.media = media;
    this.onMessage = onMessage;
    this.pageSize = pageSize;
    this.rooms = new Map(); // room -> Set<client>
  }

  connect(ws) {
    const client = { ws, id: newPeerId(), user: null, room: null, voice: false, limiter: new RateLimiter(10, 2), signals: new RateLimiter(200, 50), lastTyping: 0 };
    ws.on('message', (text) => {
      this.#onMessage(client, text).catch((err) => {
        console.error('chat error:', err);
        this.#send(client, { t: 'error', error: 'Server error' });
      });
    });
    ws.on('close', () => this.#leave(client));
    return client;
  }

  async #onMessage(client, raw) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return this.#send(client, { t: 'error', error: 'Bad JSON' });
    }
    if (!data || typeof data !== 'object') return;

    if (data.t === 'join') return this.#join(client, data);
    if (data.t === 'ping') return this.#send(client, { t: 'pong' });
    if (!client.room) return this.#send(client, { t: 'error', error: 'Join a room first' });

    switch (data.t) {
      case 'msg':
        return this.#text(client, data);
      case 'media':
        return this.#mediaMessage(client, data);
      case 'history':
        return this.#history(client, data);
      case 'typing':
        return this.#typing(client);
      case 'voice-join':
        return this.#voiceJoin(client);
      case 'voice-leave':
        return this.#voiceLeave(client);
      case 'voice-signal':
        return this.#voiceSignal(client, data);
      default:
        return this.#send(client, { t: 'error', error: 'Unknown message type' });
    }
  }

  async #join(client, data) {
    const room = cleanRoom(data.room);
    const user = cleanName(data.user);
    if (!room) return this.#send(client, { t: 'error', error: 'Room names use a-z, 0-9, - and _ (max 32)' });
    if (!user) return this.#send(client, { t: 'error', error: 'Pick a name of 1 to 32 characters' });

    const check = await checkRoomPassword({
      room,
      password: data.password,
      getKey: () => this.keys.get(room),
      setKey: (record) => this.keys.setIfMissing(room, record),
      limiter: this.guesses,
    });
    if (!check.ok) return this.#send(client, { t: 'error', code: check.code, error: check.error });

    if (client.room) this.#leave(client);
    client.room = room;
    client.user = user;
    let members = this.rooms.get(room);
    if (!members) this.rooms.set(room, (members = new Set()));
    members.add(client);

    const { messages, hasMore } = await this.store.history(room, { limit: this.pageSize });
    this.#send(client, { t: 'joined', room, user, messages, hasMore, online: this.online(room), voice: this.voiceParticipants(room), created: check.created });
    this.#broadcast(room, { t: 'presence', online: this.online(room) });
  }

  // For HTTP calls: does this password open this (existing) room?
  canRead(room, password) {
    return verifyRoomPassword({ room, password, getKey: () => this.keys.get(room), limiter: this.guesses });
  }

  #leave(client) {
    const { room } = client;
    if (!room) return;
    const wasInVoice = client.voice;
    client.voice = false;
    const members = this.rooms.get(room);
    members?.delete(client);
    client.room = null;
    if (members && members.size === 0) this.rooms.delete(room);
    else {
      this.#broadcast(room, { t: 'presence', online: this.online(room) });
      if (wasInVoice) this.#broadcast(room, { t: 'voice-state', participants: this.voiceParticipants(room) });
    }
  }

  // ---- live voice chat (see src/voice.js)

  voiceParticipants(room) {
    return [...(this.rooms.get(room) || [])].filter((c) => c.voice).map((c) => ({ id: c.id, user: c.user }));
  }

  #voiceJoin(client) {
    const room = client.room;
    const peers = this.voiceParticipants(room).filter((p) => p.id !== client.id);
    if (!client.voice && peers.length >= MAX_VOICE) {
      return this.#send(client, { t: 'error', error: `Voice chat is full (${MAX_VOICE} people)` });
    }
    client.voice = true;
    this.#send(client, { t: 'voice-joined', you: client.id, peers });
    this.#broadcast(room, { t: 'voice-state', participants: this.voiceParticipants(room) });
  }

  #voiceLeave(client) {
    if (!client.voice) return;
    client.voice = false;
    this.#broadcast(client.room, { t: 'voice-state', participants: this.voiceParticipants(client.room) });
  }

  #voiceSignal(client, data) {
    if (!client.voice || !client.signals.take()) return;
    const signal = cleanSignal(data.data);
    if (!signal || typeof data.to !== 'string') return;
    for (const c of this.rooms.get(client.room) || []) {
      if (c.id === data.to && c.voice) {
        this.#send(c, { t: 'voice-signal', from: client.id, user: client.user, data: signal });
        return;
      }
    }
  }

  async #text(client, data) {
    if (!client.limiter.take()) return this.#send(client, { t: 'error', error: 'Slow down a little' });
    const text = cleanText(data.text, MAX_TEXT);
    if (text === null) return this.#send(client, { t: 'error', error: `Messages can be up to ${MAX_TEXT} characters` });
    if (!text) return;
    const message = await this.store.append({ room: client.room, user: client.user, kind: 'text', text });
    this.#publish(message, data.cid);
  }

  async #mediaMessage(client, data) {
    if (!client.limiter.take()) return this.#send(client, { t: 'error', error: 'Slow down a little' });
    const text = cleanText(data.text, 1000);
    if (text === null) return this.#send(client, { t: 'error', error: 'Captions can be up to 1000 characters' });
    const info = await this.media.lookup(data.url);
    if (!info) return this.#send(client, { t: 'error', error: 'That file was not found. Upload it again.' });
    const message = await this.store.append({
      room: client.room,
      user: client.user,
      kind: info.kind,
      text,
      media: { url: info.url, mime: info.mime, size: info.size, name: cleanFileName(data.name) },
    });
    this.#publish(message, data.cid);
  }

  #publish(message, cid) {
    this.#broadcast(message.room, { t: 'message', message, cid: cleanCid(cid) });
    Promise.resolve()
      .then(() => this.onMessage(message))
      .catch((err) => console.error('onMessage failed:', err));
  }

  async #history(client, data) {
    const before = Number(data.before);
    if (!Number.isInteger(before) || before < 1) return;
    const room = client.room;
    const { messages, hasMore } = await this.store.history(room, { before, limit: this.pageSize });
    if (client.room === room) this.#send(client, { t: 'history', messages, hasMore });
  }

  #typing(client) {
    const now = Date.now();
    if (now - client.lastTyping < 2000) return;
    client.lastTyping = now;
    this.#broadcast(client.room, { t: 'typing', user: client.user }, client);
  }

  online(room) {
    const names = new Set();
    for (const c of this.rooms.get(room) || []) names.add(c.user);
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  #send(client, payload) {
    client.ws.send(JSON.stringify(payload));
  }

  #broadcast(room, payload, except) {
    const text = JSON.stringify(payload);
    for (const c of this.rooms.get(room) || []) {
      if (c !== except) c.ws.send(text);
    }
  }
}

function cleanCid(cid) {
  return typeof cid === 'string' && /^[\w-]{1,40}$/.test(cid) ? cid : undefined;
}
