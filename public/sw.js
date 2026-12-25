// Service worker: makes Yomate an installable app.
//   - keeps the app shell offline so it opens instantly
//   - caches photos (their URLs never change)
//   - shows push notifications, even when the app is closed
//   - receives photos and videos shared from other apps (Android share sheet)

const VERSION = 'yomate-v2';
const SHELL = ['/', '/app.js', '/style.css', '/favicon.svg', '/manifest.webmanifest', '/icons/icon-192.png'];
const MEDIA_CACHE = 'yomate-media';
const SHARE_CACHE = 'yomate-share';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('yomate-v') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  if (req.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  if (url.pathname.startsWith('/media/')) {
    if (req.headers.has('range') || !/\.(jpg|png|gif|webp)$/.test(url.pathname)) return; // videos stream from the server
    event.respondWith(cacheFirst(req));
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match('/')));
    return;
  }

  if (SHELL.includes(url.pathname)) event.respondWith(staleWhileRevalidate(req));
});

async function cacheFirst(req) {
  const cache = await caches.open(MEDIA_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(req);
  const fresh = fetch(req)
    .then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => hit);
  return hit || fresh;
}

// Keep shared files in a cache; the page picks them up after it opens.
async function receiveShare(req) {
  try {
    const form = await req.formData();
    const files = form.getAll('media').filter((f) => f && typeof f === 'object' && f.size > 0);
    const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join(' ').trim();
    await caches.delete(SHARE_CACHE);
    const cache = await caches.open(SHARE_CACHE);
    await Promise.all(
      files.slice(0, 10).map((file, i) =>
        cache.put(`/__share/${i}`, new Response(file, { headers: { 'Content-Type': file.type, 'X-Name': encodeURIComponent(file.name || 'shared') } })),
      ),
    );
    await cache.put('/__share/meta', new Response(JSON.stringify({ count: Math.min(files.length, 10), text })));
  } catch (err) {
    console.error('share failed', err);
  }
  return Response.redirect('/?share=1', 303);
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {}
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // The app is open and on screen: it already shows the message.
      if (windows.some((w) => w.visibilityState === 'visible' && w.focused)) return;
      await self.registration.showNotification(data.title || 'Yomate', {
        body: data.body || 'New message',
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag: `room-${data.room || ''}`,
        renotify: true,
        data: { room: data.room },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const room = event.notification.data?.room;
  const target = room ? `/#${room}` : '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of windows) {
        if (new URL(w.url).origin === location.origin) {
          await w.focus();
          if (room) w.postMessage({ t: 'open-room', room });
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
