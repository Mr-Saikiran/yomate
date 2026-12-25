# Deploy yomate on chat.techswitch.in

This guide puts the chat at `https://chat.techswitch.in`. To use another name, change `DOMAIN` and `PUBLIC_ORIGIN` in `.env`.

## What you need

- A Linux server (VPS) with a public IPv4 address, Docker, and the Docker Compose plugin. 1 vCPU and 1 GB RAM are enough. Plan disk space for the videos people send.
- Access to the DNS settings of `techswitch.in`.
- Ports 80 and 443 open in the server's firewall.
- Outbound HTTPS from the server, so it can send push notifications through Google, Mozilla and Apple.

## 1. Add the DNS record

In the DNS panel for `techswitch.in`, add:

| Type | Name | Value | TTL |
| --- | --- | --- | --- |
| A | `chat` | your server's IPv4 address | Auto / 300 |
| AAAA | `chat` | your server's IPv6 address (only if it has one) | Auto / 300 |

Check that the record works before you go on:

```bash
dig +short chat.techswitch.in
```

The answer must be your server's IP address.

**If techswitch.in uses Cloudflare:** set the record to **DNS only** (grey cloud) for the first start, so that Caddy can get its certificate. After that you can turn the proxy on (orange cloud). If you do, set SSL/TLS mode to **Full (strict)**. Note that the Cloudflare Free plan limits uploads to 100 MB per request, so keep `MAX_VIDEO_MB` at 95 or less when the proxy is on. WebSockets work through Cloudflare without extra settings.

## 2. Start the app

On the server:

```bash
git clone https://github.com/Mr-Saikiran/yomate.git
cd yomate
cp .env.example .env
nano .env                 # set ACME_EMAIL to an address you read
docker compose up -d --build
```

Caddy gets a Let's Encrypt certificate for `chat.techswitch.in` on the first request. This takes a few seconds. Then open `https://chat.techswitch.in`.

HTTPS is required to install the app, and for notifications.

Check that it runs:

```bash
docker compose ps
docker compose logs -f caddy app
curl https://chat.techswitch.in/healthz      # {"ok":true}
```

## 3. Updates

```bash
git pull
docker compose up -d --build
```

The history and media are in the `chat-data` volume, so updates keep them.

## 4. Backups

The chat history is a single file, and the media is a folder. Both are in the `chat-data` volume:

```bash
docker run --rm -v yomate_chat-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/yomate-$(date +%F).tar.gz -C /data .
```

To restore, stop the app, extract the archive into the volume, and start the app again.

## Without Docker

1. Install Node.js 22 or newer.
2. Copy the repository to `/opt/yomate`.
3. Use `deploy/yomate.service` with systemd. The app then listens on `127.0.0.1:3000`.
4. Put Caddy or nginx in front for HTTPS. For Caddy, the whole config is:

   ```
   chat.techswitch.in {
   	request_body {
   		max_size 110MB
   	}
   	reverse_proxy 127.0.0.1:3000
   }
   ```

   For nginx, set `client_max_body_size 110m;`, and pass the `Upgrade` and `Connection` headers for `/ws`.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Caddy logs `no such host` or a challenge fails | The DNS record is missing, is still spreading, or is proxied by Cloudflare. Check with `dig`, and use DNS only for the first start. |
| The page loads but always says "Reconnecting" | `PUBLIC_ORIGIN` must match the address in the browser exactly, for example `https://chat.techswitch.in` with no trailing slash. |
| Large videos fail with "File is too large" | Raise `MAX_VIDEO_MB` in `.env` and `max_size` in `deploy/Caddyfile`, then run `docker compose up -d`. |
