// Web Push from scratch, with node:crypto only.
//   - VAPID (RFC 8292): an ES256 JWT that identifies this server
//   - Message encryption (RFC 8291, aes128gcm from RFC 8188)
//
// With this, the installed app gets a notification even when it is closed.

import { createECDH, createHmac, createCipheriv, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (str) => Buffer.from(str, 'base64url');

// Hosts of the browser push services. Subscriptions to any other host are
// refused, so a client cannot make this server send requests elsewhere.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge, Android
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /(^|\.)push\.apple\.com$/, // Safari, iOS
  /(^|\.)notify\.windows\.com$/, // old Edge
];

export function isPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((re) => re.test(url.hostname));
  } catch {
    return false;
  }
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

// RFC 8291 encryption. `salt` and `asPrivate` are only passed by tests.
export function encryptPayload(payload, { p256dh, auth }, { salt = randomBytes(16), asPrivate } = {}) {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('Bad subscription keys');

  const ecdh = createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.from(payload)), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

// VAPID keys: kept in DATA_DIR/vapid.json, made on first start.
export async function loadVapidKeys(dataDir) {
  const file = path.join(dataDir, 'vapid.json');
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = privateKey.export({ format: 'jwk' });
    const pub = publicKey.export({ format: 'jwk' });
    const keys = {
      publicKey: b64url(Buffer.concat([Buffer.from([4]), fromB64url(pub.x), fromB64url(pub.y)])),
      privateJwk: jwk,
    };
    await writeFile(file, JSON.stringify(keys), { mode: 0o600 });
    return keys;
  }
}

export function vapidHeader(endpoint, keys, subject, now = Date.now()) {
  const { origin } = new URL(endpoint);
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({ aud: origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const key = createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${keys.publicKey}`;
}

// Send one notification. Resolves to the HTTP status code.
export function sendPush(subscription, payload, keys, subject) {
  const body = encryptPayload(payload, subscription.keys);
  return new Promise((resolve, reject) => {
    const req = https.request(
      subscription.endpoint,
      {
        method: 'POST',
        timeout: 10000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'Content-Length': body.length,
          TTL: '86400',
          Urgency: 'high',
          Authorization: vapidHeader(subscription.endpoint, keys, subject),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('timeout', () => req.destroy(new Error('Push request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

// Who wants notifications for which room. Kept in DATA_DIR/push.json.
export class PushService {
  constructor(dataDir, { subject = 'mailto:admin@example.com', send = sendPush } = {}) {
    this.file = path.join(dataDir, 'push.json');
    this.dataDir = dataDir;
    this.subject = subject;
    this.send = send;
    this.subs = []; // { endpoint, keys: { p256dh, auth }, room, user }
    this.saving = Promise.resolve();
  }

  async init() {
    this.keys = await loadVapidKeys(this.dataDir);
    try {
      this.subs = JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      this.subs = [];
    }
    return this;
  }

  get publicKey() {
    return this.keys.publicKey;
  }

  #save() {
    const text = JSON.stringify(this.subs);
    this.saving = this.saving.then(() => writeFile(this.file, text, { mode: 0o600 })).catch((err) => console.error('push save failed:', err));
    return this.saving;
  }

  // Returns an error message, or null when the subscription was stored.
  subscribe({ subscription, room, user }) {
    const endpoint = subscription?.endpoint;
    const p256dh = subscription?.keys?.p256dh;
    const auth = subscription?.keys?.auth;
    if (!isPushEndpoint(endpoint)) return 'Unknown push service';
    if (typeof p256dh !== 'string' || typeof auth !== 'string') return 'Missing keys';
    if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) return 'Bad keys';
    this.subs = this.subs.filter((s) => !(s.endpoint === endpoint && s.room === room));
    this.subs.push({ endpoint, keys: { p256dh, auth }, room, user });
    if (this.subs.length > 50000) this.subs.shift();
    this.#save();
    return null;
  }

  unsubscribe({ endpoint, room }) {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => !(s.endpoint === endpoint && (!room || s.room === room)));
    if (this.subs.length !== before) this.#save();
  }

  isSubscribed(endpoint, room) {
    return this.subs.some((s) => s.endpoint === endpoint && s.room === room);
  }

  // Tell everyone in the room, except the sender, about a new message.
  async notify(message) {
    const targets = this.subs.filter((s) => s.room === message.room && s.user !== message.user);
    if (!targets.length) return;
    const preview =
      message.kind === 'image' ? `📷 Photo${message.text ? `: ${message.text}` : ''}` : message.kind === 'video' ? `🎬 Video${message.text ? `: ${message.text}` : ''}` : message.text;
    const payload = JSON.stringify({
      title: `${message.user} in #${message.room}`,
      body: preview.slice(0, 180),
      room: message.room,
      id: message.id,
    });
    const gone = new Set();
    await Promise.all(
      targets.map(async (sub) => {
        try {
          const status = await this.send(sub, payload, this.keys, this.subject);
          if (status === 404 || status === 410) gone.add(sub.endpoint);
        } catch (err) {
          console.error('push failed:', err.message);
        }
      }),
    );
    if (gone.size) {
      this.subs = this.subs.filter((s) => !gone.has(s.endpoint));
      this.#save();
    }
  }
}
