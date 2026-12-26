import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHmac, createDecipheriv, createPublicKey, verify } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encryptPayload, isPushEndpoint, loadVapidKeys, vapidHeader, PushService } from '../src/webpush.js';

const b = (s) => Buffer.from(s, 'base64url');

// RFC 8291, Appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

// What a browser does: decrypt with its private key.
function decrypt(body, uaPrivate, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const uaPublic = ecdh.getPublicKey();
  const h = (k, d) => createHmac('sha256', k).update(d).digest();
  const ikm = h(h(auth, ecdh.computeSecret(asPublic)), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = h(salt, ikm);
  const cek = h(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = h(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([d.update(ciphertext.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2);
  return plain.subarray(0, -1).toString();
}

test('encryption matches the RFC 8291 example', () => {
  const out = encryptPayload(RFC.plaintext, { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: b(RFC.salt), asPrivate: b(RFC.asPrivate) });
  assert.equal(out.toString('base64url'), RFC.body);
});

test('random encryption decrypts back', () => {
  const out = encryptPayload('{"hi":"👋"}', { p256dh: RFC.uaPublic, auth: RFC.auth });
  assert.equal(decrypt(out, b(RFC.uaPrivate), b(RFC.auth)), '{"hi":"👋"}');
});

test('VAPID JWT is a valid ES256 signature for the push service origin', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'yomate-vapid-'));
  const keys = await loadVapidKeys(dir);
  assert.deepEqual(await loadVapidKeys(dir), keys, 'keys are kept between starts');
  const header = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', keys, 'mailto:a@b.c');
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  assert.equal(k, keys.publicKey);
  const [h, c, s] = jwt.split('.');
  assert.equal(JSON.parse(b(c)).aud, 'https://fcm.googleapis.com');
  const pub = b(keys.publicKey);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, b(s)));
});

test('only real push services are accepted', () => {
  assert.ok(isPushEndpoint('https://fcm.googleapis.com/fcm/send/x'));
  assert.ok(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'));
  assert.ok(isPushEndpoint('https://web.push.apple.com/x'));
  assert.ok(!isPushEndpoint('http://fcm.googleapis.com/x'));
  assert.ok(!isPushEndpoint('https://fcm.googleapis.com.evil.example/x'));
  assert.ok(!isPushEndpoint('https://169.254.169.254/latest'));
  assert.ok(!isPushEndpoint('https://fcm.googleapis.com:8443/x'));
});

test('notify skips the sender and drops expired subscriptions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'yomate-push-'));
  const sent = [];
  const push = await new PushService(dir, {
    send: async (sub, payload) => {
      sent.push({ user: sub.user, payload: JSON.parse(payload) });
      return sub.user === 'gone' ? 410 : 201;
    },
  }).init();
  const keys = { p256dh: RFC.uaPublic, auth: RFC.auth };
  for (const user of ['alice', 'bob', 'gone']) {
    assert.equal(push.subscribe({ subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${user}`, keys }, room: 'r', user }), null);
  }
  assert.equal(push.subscribe({ subscription: { endpoint: 'https://evil.example/x', keys }, room: 'r', user: 'x' }), 'Unknown push service');
  await push.notify({ id: 1, room: 'r', user: 'alice', kind: 'image', text: 'beach' });
  assert.deepEqual(sent.map((s) => s.user).sort(), ['bob', 'gone']);
  assert.equal(sent[0].payload.body, '📷 Photo: beach');
  assert.deepEqual(push.subs.map((s) => s.user).sort(), ['alice', 'bob']);
});

test('voice message notification text', async () => {
  const { notificationFor } = await import('../src/pushrules.js');
  assert.equal(notificationFor({ id: 1, room: 'r', user: 'Sunny', kind: 'audio', text: '' }).body, '🎤 Voice message');
});
