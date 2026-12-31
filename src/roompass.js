// Room passwords, shared by the Node server and the Cloudflare Worker.
//
// The first person to open a room picks its password. Everyone after that
// must type the same password to read or post. Only a salted PBKDF2 hash is
// stored, never the password itself. Uses Web Crypto, which Node 22 and
// Workers both have.

export const MIN_PASSWORD = 4;
export const MAX_PASSWORD = 128;
const ITERATIONS = 20000; // kept low enough for the Workers CPU limit
const PASSWORD_ERROR = `Room passwords are ${MIN_PASSWORD} to ${MAX_PASSWORD} characters`;

export const JOIN_ERRORS = {
  needPassword: { code: 'need-password', error: `Pick a password for this new room (${MIN_PASSWORD} to ${MAX_PASSWORD} characters)` },
  badPassword: { code: 'bad-password', error: 'Wrong password for this room' },
  tooMany: { code: 'too-many', error: 'Too many wrong passwords. Wait a minute and try again.' },
};

export function cleanPassword(value) {
  if (typeof value !== 'string') return null;
  const n = [...value].length;
  return n >= MIN_PASSWORD && n <= MAX_PASSWORD ? value : null;
}
export { PASSWORD_ERROR };

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

// Returns a record to store: { salt, hash, iterations }.
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64(salt), hash: b64(await derive(password, salt, ITERATIONS)), iterations: ITERATIONS };
}

export async function checkPassword(password, record) {
  if (!record || typeof password !== 'string') return false;
  const got = await derive(password, unb64(record.salt), record.iterations);
  const want = unb64(record.hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

// Slows down guessing: each room allows 10 wrong passwords in a burst, then
// one more every 6 seconds.
export class GuessLimiter {
  constructor({ burst = 10, perSecond = 1 / 6 } = {}) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.buckets = new Map();
  }
  #bucket(key) {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b) this.buckets.set(key, (b = { tokens: this.burst, last: now }));
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.last) / 1000) * this.perSecond);
    b.last = now;
    if (this.buckets.size > 10000) this.buckets.clear();
    return b;
  }
  blocked(key) {
    return this.#bucket(key).tokens < 1;
  }
  fail(key) {
    this.#bucket(key).tokens -= 1;
  }
}

// One join check for both servers.
//   getKey(): stored record or null
//   setKey(record): store it if the room still has none; returns the record now stored
// Returns { ok: true, created } or { ok: false, code, error }.
export async function checkRoomPassword({ room, password, getKey, setKey, limiter }) {
  let record = await getKey();
  const clean = cleanPassword(password);
  if (!record) {
    if (!clean) return { ok: false, ...JOIN_ERRORS.needPassword };
    const fresh = await hashPassword(clean);
    record = await setKey(fresh);
    if (record === fresh) return { ok: true, created: true };
    // Someone else created the room a moment ago: check against theirs.
  }
  if (limiter.blocked(room)) return { ok: false, ...JOIN_ERRORS.tooMany };
  if (clean && (await checkPassword(clean, record))) return { ok: true, created: false };
  limiter.fail(room);
  return { ok: false, ...JOIN_ERRORS.badPassword };
}

// For HTTP calls (history, notifications): the room must already exist and
// the password must match. Never creates a room.
export async function verifyRoomPassword({ room, password, getKey, limiter }) {
  const record = await getKey();
  if (!record) return false;
  if (limiter.blocked(room)) return false;
  const clean = cleanPassword(password);
  if (clean && (await checkPassword(clean, record))) return true;
  limiter.fail(room);
  return false;
}
