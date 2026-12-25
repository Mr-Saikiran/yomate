// Make a VAPID key pair for push notifications on Cloudflare.
//   node scripts/vapid-keys.mjs
// Prints the public key (put it in wrangler.jsonc vars as VAPID_PUBLIC_KEY)
// and writes the private key to .vapid-private.json for:
//   npx wrangler secret put VAPID_PRIVATE_JWK < .vapid-private.json
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = privateKey.export({ format: 'jwk' });
const pub = publicKey.export({ format: 'jwk' });
const raw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]);
writeFileSync('.vapid-private.json', JSON.stringify(jwk), { mode: 0o600 });
console.log(raw.toString('base64url'));
