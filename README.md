# yomate

A small, self-hosted group chat. People can send text, photos and videos, and the history is saved on disk.

- Rooms: share a link such as `https://chat.techswitch.in/#family` to invite people.
- Photos (JPEG, PNG, GIF, WebP, up to 15 MB) and videos (MP4, MOV, WebM, up to 100 MB). Add them with the paperclip button, by drag and drop, or by pasting.
- Chat history is saved and survives restarts. Older messages load when you scroll up.
- Shows who is online and who is typing, and reconnects on its own when the connection drops.
- Works on phones and desktops, in light and dark mode.
- Has no npm dependencies. It needs only Node.js 22 or newer.

## Built from the build-my-own tutorials

Each main part follows a guide from the [build-my-own](https://github.com/Mr-Saikiran/build-my-own) list and is written from scratch:

| Part | File | Tutorial from build-my-own |
| --- | --- | --- |
| WebSocket server (RFC 6455 handshake, framing, masking, ping/pong, close) | `src/websocket.js` | *Building a simple websockets server from scratch* (Web Server section) |
| HTTP server, routing, uploads, video streaming with Range requests | `src/server.js`, `src/media.js` | *Build Your Own Web Server From Scratch In JavaScript* (Web Server section) |
| Chat history database: an append-only log with CRC checks and an in-memory index | `src/store.js` | *Build your own fast, persistent KV store* and *Let's Build a Simple Database* (Database section) |
| Rooms, presence, typing, rate limits | `src/chat.js` | — |
| Browser client | `public/` | — |

## Run it locally

```bash
npm start            # http://localhost:3000
npm test             # unit and end-to-end tests
```

Data goes in `./data` by default:

- `data/messages.log` holds the chat history, one record per line: `<crc32> <json>`.
- `data/media/` holds the uploaded photos and videos.

Back up the whole `data` folder to keep the history.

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

## Deploy on techswitch.in

See [docs/DEPLOY.md](docs/DEPLOY.md). In short: point `chat.techswitch.in` at your server and run `docker compose up -d --build`. Caddy gets the HTTPS certificate for you.

## How it works

```
browser ──HTTPS──▶ Caddy (chat.techswitch.in, TLS) ──▶ Node app :3000
                                                     ├─ GET  /            web page
                                                     ├─ POST /api/upload  photo or video → data/media/
                                                     ├─ GET  /media/<id>  file, with Range support
                                                     ├─ GET  /api/rooms/<room>/messages?before=<id>
                                                     └─ WS   /ws          live chat (JSON messages)
```

1. To send a photo or video, the browser first uploads the file to `/api/upload`. The server checks the file's first bytes to find its real type. It accepts only the formats listed above, so an SVG or HTML file is refused. The file is saved under a random name.
2. The browser then sends `{ "t": "media", "url": "/media/<id>.jpg" }` on the WebSocket. The server checks that the file exists, saves the message in the log and sends it to everyone in the room.
3. When someone joins a room, they get the last 50 messages. Scrolling up asks for older pages with `{ "t": "history", "before": <id> }`.

The full message protocol is described at the top of `src/chat.js`.

## Limits

- There are no accounts or passwords. Anyone who knows a room name can read it and post in it. Use room names that are hard to guess for private chats, or put the site behind a login, such as Cloudflare Access or Caddy `basic_auth`.
- Messages cannot be edited or deleted from the app.
- It is one process with the room index in memory. That works for families, teams and small communities, not for millions of messages.
