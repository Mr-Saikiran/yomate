#!/usr/bin/env bash
# Deploy Yomate to Cloudflare (Workers + Durable Objects + R2) at chat.techswitch.in.
#
# Run from the repository root:
#   npx wrangler login              # once, opens the browser (or set CLOUDFLARE_API_TOKEN)
#   bash scripts/deploy-cloudflare.sh
set -euo pipefail
cd "$(dirname "$0")/.."

export WRANGLER_SEND_METRICS=false
npm install --no-audit --no-fund

echo "== Cloudflare account"
npx wrangler whoami

echo "== R2 bucket for photos and videos"
if npx wrangler r2 bucket list 2>/dev/null | grep -q "yomate-media"; then
  echo "yomate-media already exists"
else
  npx wrangler r2 bucket create yomate-media
fi

echo "== Deploy the Worker"
npx wrangler deploy

echo "== Push notification keys"
if npx wrangler secret list 2>/dev/null | grep -q VAPID_PRIVATE_JWK; then
  echo "keys already set"
else
  pub="$(node scripts/vapid-keys.mjs)"
  printf %s "$pub" | npx wrangler secret put VAPID_PUBLIC_KEY
  npx wrangler secret put VAPID_PRIVATE_JWK < .vapid-private.json
  rm -f .vapid-private.json
fi

echo "== Check the live site"
for i in $(seq 1 30); do
  if curl -fsS https://chat.techswitch.in/healthz >/dev/null 2>&1; then break; fi
  sleep 5
done
node scripts/smoke.mjs https://chat.techswitch.in
echo "Live at https://chat.techswitch.in"
