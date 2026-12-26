import path from 'node:path';

const mb = (name, fallback) => Math.round(Number(process.env[name] || fallback) * 1024 * 1024);

export function loadConfig(overrides = {}) {
  const dataDir = path.resolve(process.env.DATA_DIR || 'data');
  return {
    host: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 3000),
    dataDir,
    // Public address of the app, e.g. https://chat.techswitch.in.
    // When set, WebSocket connections from other origins are refused.
    publicOrigin: (process.env.PUBLIC_ORIGIN || '').replace(/\/$/, ''),
    // Read the client IP from X-Forwarded-For (set when behind Caddy/nginx).
    trustProxy: process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true',
    maxImageBytes: mb('MAX_IMAGE_MB', 15),
    maxVideoBytes: mb('MAX_VIDEO_MB', 100),
    maxAudioBytes: mb('MAX_AUDIO_MB', 10),
    // Extra ICE servers for voice calls, as JSON, e.g. a TURN server:
    // [{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]
    iceServers: process.env.ICE_SERVERS || '',
    // Contact for push services (VAPID "sub"), a mailto: or https: URL.
    vapidSubject: process.env.VAPID_SUBJECT || 'mailto:admin@techswitch.in',
    historyPageSize: 50,
    ...overrides,
  };
}
