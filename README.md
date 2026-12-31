# yomate

A small, self-hosted group chat. People can send text, photos and videos, and the history is saved on disk.

- Rooms: share a link such as `https://chat.techswitch.in/#family` to invite people.
- Photos (JPEG, PNG, GIF, WebP, up to 15 MB) and videos (MP4, MOV, WebM, up to 100 MB). Add them with the paperclip button, by drag and drop, or by pasting.
- Chat history is saved and survives restarts. Older messages load when you scroll up.
- **Voice messages:** tap the mic, speak, then tap send (up to 5 minutes).
- **Voice chat:** tap the headset button to talk live with up to 8 people in a room. Audio goes directly between the browsers (WebRTC). The server only passes the call setup along.
- Shows who is online and who is typing, and reconnects on its own when the connection drops.
- Works on phones and desktops, in light and dark mode.
- **Installs as an app** on Android, iPhone, Windows, macOS and ChromeOS. It gets its own icon and window, opens offline, sends push notifications even when closed, and appears in the Android share sheet, so you can share photos and videos from the gallery straight into a room.
- Has no npm dependencies. It needs only Node.js 22 or newer.

## Built from the build-my-own tutorials

Each main part follows a guide from the [build-my-own](https://github.com/Mr-Saikiran/build-my-own) list and is written from scratch:

| Part | File | Tutorial from build-my-own |
| --- | --- | --- |
| WebSocket server (RFC 6455 handshake, framing, masking, ping/pong, close) | `src/websocket.js` | *Building a simple websockets server from scratch* (Web Server section) |
| HTTP server, routing, uploads, video streaming with Range requests | `src/server.js`, `src/media.js` | *Build Your Own Web Server From Scratch In JavaScript* (Web Server section) |
| Chat history database: an append-only log with CRC checks and an in-memory index | `src/store.js` | *Build your own fast, persistent KV store* and *Let's Build a Simple Database* (Database section) |
| Rooms, presence, typing, rate limits | `src/chat.js` | — |
| Push notifications: VAPID (RFC 8292) and payload encryption (RFC 8291), checked against the RFC test vector | `src/webpush.js` | — |
| Installable app: manifest, service worker, share target | `public/manifest.webmanifest`, `public/sw.js` | — |
| Browser client | `public/` | — |

## Run it locally

```bash
npm start            # http://localhost:3000
npm test             # unit and end-to-end tests
```

Data goes in `./data` by default:

- `data/messages.log` holds the chat history, one record per line: `<crc32> <json>`.
- `data/media/` holds the uploaded photos and videos.
- `data/vapid.json` and `data/push.json` hold the push key and the notification subscriptions. If you lose `vapid.json`, everyone has to turn notifications on again.

Back up the whole `data` folder to keep the history.

## Install the app

The app installs from the website. No app store is needed. The site must be served over HTTPS, which the deploy below sets up.

| Device | How to install |
| --- | --- |
| Android (Chrome, Edge, Samsung Internet) | Tap **Install** in the chat header, or use the browser menu, then **Install app** |
| iPhone / iPad (iOS 16.4+) | In Safari, tap **Share**, then **Add to Home Screen**. Notifications on iOS work only in the installed app. |
| Windows / macOS / ChromeOS (Chrome, Edge) | Click **Install** in the chat header, or the install icon in the address bar |

To get notifications, tap the bell in a room. Each room is turned on separately. You don't get notifications for your own messages, or while the app is open on screen.

## Android app (APK)

Download the APK from https://chat.techswitch.in/yomate.apk (the "Get the Android
app" button on the home page, shown on Android phones), or from
[GitHub](https://github.com/Mr-Saikiran/yomate/raw/claude/fervent-carson-9o5mfy/public/yomate.apk),
and open it on your phone. Android asks you to allow installs from your browser
or file manager the first time.

The app in `android/` is a Trusted Web Activity: it opens chat.techswitch.in full
screen, with its own icon, splash screen, notifications, room links and
"Share to Yomate" from the gallery. Updates to the website show up in the app
straight away, so the APK only needs a new version when the Android side changes.

Android shows the app without a browser bar only when
`https://chat.techswitch.in/.well-known/assetlinks.json` lists the app's signing
key (see `src/assetlinks.js`). Until that file is live, the app still works but
shows a small address bar at the top.

To build it yourself (JDK 17 and the Android SDK, API 36):

```bash
cd android
cat > keystore.properties <<'KEYS'   # never commit this file or the .jks
storeFile=/absolute/path/yomate-release.jks
storePassword=...
keyAlias=yomate
keyPassword=...
KEYS
./gradlew assembleRelease
cp app/build/outputs/apk/release/app-release.apk ../public/yomate.apk   # served at /yomate.apk
```

Sign every update with the same key, or phones refuse to install it over the
old version. If you use a new key, add its SHA-256 to `src/assetlinks.js`.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Address to listen on |
| `DATA_DIR` | `./data` | Where the history and media are stored |
| `PUBLIC_ORIGIN` | (empty) | For example `https://chat.techswitch.in`. When set, sockets and uploads from other sites are refused. |
| `TRUST_PROXY` | off | Set to `1` behind Caddy or nginx, so rate limits use the real client IP |
| `MAX_IMAGE_MB` | `15` | Largest photo |
| `MAX_VIDEO_MB` | `100` | Largest video |
| `MAX_AUDIO_MB` | `10` | Largest voice message |
| `ICE_SERVERS` | (empty) | Extra servers for voice chat as JSON, for example a TURN server for very strict networks: `[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]` |
| `VAPID_SUBJECT` | `mailto:admin@techswitch.in` | Contact address that push services see |

## Deploy on techswitch.in

### Cloudflare (no server needed)

```bash
npx wrangler login                    # once; or set CLOUDFLARE_API_TOKEN
bash scripts/deploy-cloudflare.sh     # Worker, push keys, chat.techswitch.in, smoke test
```

This version runs as a Cloudflare Worker (`cloudflare/worker.js`). Each room is a Durable Object that keeps the room's history in SQLite. Each photo or video is its own Durable Object, stored in 1 MB chunks, so R2 is not needed. The domain `chat.techswitch.in` and its certificate are set up by Cloudflare. Videos are limited to 95 MB, because the Cloudflare Free plan caps uploads at 100 MB.

### Your own server

See [docs/DEPLOY.md](docs/DEPLOY.md). In short: point `chat.techswitch.in` at your server and run `docker compose up -d --build`. Caddy gets the HTTPS certificate for you.

## How it works

```
browser ──HTTPS──▶ Caddy (chat.techswitch.in, TLS) ──▶ Node app :3000
                                                     ├─ GET  /            web page
                                                     ├─ POST /api/upload  photo or video → data/media/
                                                     ├─ GET  /media/<id>  file, with Range support
                                                     ├─ GET  /api/rooms/<room>/messages?before=<id>  (header X-Room-Password)
                                                     └─ WS   /ws          live chat (JSON messages)
```

1. To send a photo or video, the browser first uploads the file to `/api/upload`. The server checks the file's first bytes to find its real type. It accepts only the formats listed above, so an SVG or HTML file is refused. The file is saved under a random name.
2. The browser then sends `{ "t": "media", "url": "/media/<id>.jpg" }` on the WebSocket. The server checks that the file exists, saves the message in the log and sends it to everyone in the room.
3. Joining sends `{ "t": "join", "room", "user", "password" }`. A new room is locked with that password; an existing room refuses a wrong one. Then the person gets the last 50 messages. Scrolling up asks for older pages with `{ "t": "history", "before": <id> }`.

The full message protocol is described at the top of `src/chat.js`.

## Limits

- Each room has a password, set by the first person who opens it. Without it, nobody can read the room, post in it, or turn on its notifications. Only a salted PBKDF2 hash is stored (`src/roompass.js`), and wrong guesses are slowed down to about 10 a minute per room.
- A password can't be changed or reset from the app yet. Rooms that existed before passwords were added get the password of the next person who opens them.
- There are no user accounts: names are not checked, so anyone with the password can post under any name.
- Uploads are not tied to a room. Photo and video links are random and can't be guessed, but anyone who gets a link can open that file.
- Messages cannot be edited or deleted from the app.
- It is one process with the room index in memory. That works for families, teams and small communities, not for millions of messages.

## Voice chat notes

- The browser asks for microphone access the first time. That needs HTTPS, which both deploys set up.
- Calls use public STUN servers (Cloudflare and Google) to connect people directly. A few strict networks, such as some offices and mobile carriers, block direct connections. Those people need a TURN server, set with `ICE_SERVERS`. Cloudflare Realtime TURN or a self-hosted coturn both work.
- Everyone sends audio to everyone else, so calls are limited to 8 people.
