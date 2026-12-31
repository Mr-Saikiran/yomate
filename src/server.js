// HTTP server: static files, uploads, media, a small JSON API, and the
// WebSocket upgrade. Built on node:http only.
// Based on the build-my-own tutorial "Build Your Own Web Server From Scratch In JavaScript".

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleUpgrade } from './websocket.js';
import { MessageStore } from './store.js';
import { MediaStore } from './media.js';
import { ChatHub, cleanName, cleanRoom } from './chat.js';
import { PushService } from './webpush.js';
import { iceServers } from './voice.js';
import { ASSET_LINKS } from './assetlinks.js';
import { RoomKeys } from './roomkeys.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/maskable-512.png': ['icons/maskable-512.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['icons/apple-touch-icon.png', 'image/png'],
  '/yomate.apk': ['yomate.apk', 'application/vnd.android.package-archive'],
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss:; " +
    "style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

export async function createChatServer(config) {
  const store = await new MessageStore(config.dataDir).open();
  const media = await new MediaStore(path.join(config.dataDir, 'media'), config).init();
  const push = await new PushService(config.dataDir, { subject: config.vapidSubject, send: config.pushSend }).init();
  const keys = new RoomKeys(config.dataDir);
  const hub = new ChatHub({ store, media, keys, pageSize: config.historyPageSize, onMessage: (m) => push.notify(m) });
  const uploadLimits = new Map(); // ip -> { count, resetAt }

  const clientIp = (req) => {
    if (config.trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      if (fwd) return fwd.split(',')[0].trim();
    }
    return req.socket.remoteAddress;
  };

  const allowOrigin = (origin) => {
    if (!config.publicOrigin) return true;
    return origin === config.publicOrigin;
  };

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      console.error('request error:', err);
      if (!res.headersSent) json(res, 500, { error: 'Server error' });
      else res.destroy();
    }
  });

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;

    if ((req.method === 'GET' || req.method === 'HEAD') && STATIC[pathname]) {
      const [file, type] = STATIC[pathname];
      const body = await readFile(path.join(PUBLIC_DIR, file));
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/media/')) {
      return media.serve(req, res, pathname.slice('/media/'.length));
    }

    if (pathname === '/api/upload') {
      if (req.method !== 'POST') return json(res, 405, { error: 'Use POST' });
      if (config.publicOrigin && req.headers.origin && req.headers.origin !== config.publicOrigin) {
        return json(res, 403, { error: 'Forbidden' });
      }
      if (!takeUpload(clientIp(req))) return json(res, 429, { error: 'Too many uploads. Wait a minute.' }, true);
      try {
        const saved = await media.save(req, { voice: url.searchParams.get('type') === 'voice' });
        return json(res, 201, saved);
      } catch (err) {
        if (!err.status) throw err;
        return json(res, err.status, { error: err.message }, true);
      }
    }

    const historyMatch = /^\/api\/rooms\/([^/]+)\/messages$/.exec(pathname);
    if (req.method === 'GET' && historyMatch) {
      const room = cleanRoom(decodeURIComponent(historyMatch[1]));
      if (!room) return json(res, 400, { error: 'Bad room name' });
      if (!(await hub.canRead(room, req.headers['x-room-password']))) return json(res, 401, { error: 'Wrong room password' });
      const before = Number(url.searchParams.get('before')) || Infinity;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || config.historyPageSize));
      return json(res, 200, await store.history(room, { before, limit }));
    }

    if (req.method === 'GET' && pathname === '/api/voice/ice') {
      return json(res, 200, { iceServers: iceServers(config.iceServers) });
    }

    if (req.method === 'GET' && pathname === '/api/push/key') {
      return json(res, 200, { publicKey: push.publicKey });
    }

    if (req.method === 'POST' && (pathname === '/api/push/subscribe' || pathname === '/api/push/unsubscribe' || pathname === '/api/push/status')) {
      if (config.publicOrigin && req.headers.origin && req.headers.origin !== config.publicOrigin) {
        return json(res, 403, { error: 'Forbidden' });
      }
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'Bad JSON' });
      const room = cleanRoom(body.room);
      if (pathname === '/api/push/unsubscribe') {
        if (typeof body.endpoint === 'string') push.unsubscribe({ endpoint: body.endpoint, room });
        return json(res, 200, { ok: true });
      }
      if (!room) return json(res, 400, { error: 'Bad room name' });
      if (!(await hub.canRead(room, body.password))) return json(res, 401, { error: 'Wrong room password' });
      if (pathname === '/api/push/status') {
        return json(res, 200, { subscribed: push.isSubscribed(body.endpoint, room) });
      }
      const user = cleanName(body.user);
      if (!user) return json(res, 400, { error: 'Bad name' });
      const error = push.subscribe({ subscription: body.subscription, room, user });
      return error ? json(res, 400, { error }) : json(res, 201, { ok: true });
    }

    // Share target: the service worker normally answers this. If it did not
    // (first visit, old browser), go to the app.
    if (pathname === '/share-target') {
      req.resume();
      res.writeHead(303, { Location: '/' });
      return res.end();
    }

    if (req.method === 'GET' && pathname === '/healthz') return json(res, 200, { ok: true });
    if (req.method === 'GET' && pathname === '/.well-known/assetlinks.json') return json(res, 200, ASSET_LINKS);

    return json(res, 404, { error: 'Not found' });
  }

  // 30 uploads per IP per minute.
  function takeUpload(ip) {
    const now = Date.now();
    let entry = uploadLimits.get(ip);
    if (!entry || entry.resetAt < now) uploadLimits.set(ip, (entry = { count: 0, resetAt: now + 60000 }));
    entry.count += 1;
    if (uploadLimits.size > 10000) {
      for (const [key, value] of uploadLimits) if (value.resetAt < now) uploadLimits.delete(key);
    }
    return entry.count <= 30;
  }

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname !== '/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const ws = handleUpgrade(req, socket, head, { allowOrigin, maxPayload: 64 * 1024 });
    if (ws) hub.connect(ws);
  });

  // Long uploads on slow phones need time.
  server.requestTimeout = 15 * 60 * 1000;

  return {
    server,
    store,
    hub,
    push,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await store.close();
    },
  };
}

// Read a small JSON request body (up to 16 KB). Returns null if it is bad.
function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) return resolve(null);
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' ? value : null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function json(res, status, body, close = false) {
  const text = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (close) headers.Connection = 'close';
  res.writeHead(status, headers);
  res.end(text);
}
