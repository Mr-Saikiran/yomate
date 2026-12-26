// Image and video uploads, and serving them back with HTTP Range support
// so that videos can seek.
//
// The file type comes from the file's first bytes (its "magic number"),
// never from the name or the Content-Type the browser sends. Only the
// formats below are accepted. SVG and HTML are refused, so an upload can
// never run script on this site.

import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { TYPES, MEDIA_NAME, sniff, parseRange, storedExtension, limitFor, UPLOAD_ERROR, VOICE_ERROR } from './filetypes.js';

export { TYPES, MEDIA_NAME, sniff, parseRange };

export class MediaStore {
  constructor(dir, { maxImageBytes, maxVideoBytes, maxAudioBytes = 10 * 1024 * 1024 }) {
    this.dir = dir;
    this.tmpDir = path.join(dir, 'tmp');
    this.maxImageBytes = maxImageBytes;
    this.maxVideoBytes = maxVideoBytes;
    this.maxAudioBytes = maxAudioBytes;
  }

  async init() {
    await mkdir(this.tmpDir, { recursive: true });
    return this;
  }

  // Stream a request body to disk. Resolves to { file, url, mime, kind, size },
  // or rejects with an Error that has an HTTP `status`.
  // With { voice: true } only audio is accepted (voice messages).
  save(req, { voice = false } = {}) {
    const limits = { image: this.maxImageBytes, video: this.maxVideoBytes, audio: this.maxAudioBytes };
    const hardLimit = voice ? limits.audio : Math.max(limits.image, limits.video, limits.audio);
    const refused = voice ? VOICE_ERROR : UPLOAD_ERROR;
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > hardLimit) {
      return Promise.reject(httpError(413, 'File is too large'));
    }

    const id = randomBytes(16).toString('hex');
    const tmp = path.join(this.tmpDir, id);
    const out = createWriteStream(tmp, { flags: 'wx' });

    return new Promise((resolve, reject) => {
      let size = 0;
      let head = Buffer.alloc(0);
      let ext = null;
      let failed = false;

      const fail = (err) => {
        if (failed) return;
        failed = true;
        req.unpipe?.();
        req.resume(); // drain what is left so the response can be sent
        out.destroy();
        unlink(tmp).catch(() => {});
        reject(err);
      };

      req.on('data', (chunk) => {
        if (failed) return;
        size += chunk.length;
        if (!ext) {
          if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16)]);
          if (head.length >= 16) {
            ext = storedExtension(sniff(head), voice);
            if (!ext) return fail(httpError(415, refused));
          }
        }
        const limit = ext ? limitFor(TYPES[ext].kind, limits) : hardLimit;
        if (size > limit) return fail(httpError(413, 'File is too large'));
        if (!out.write(chunk)) {
          req.pause();
          out.once('drain', () => req.resume());
        }
      });
      req.on('aborted', () => fail(httpError(400, 'Upload was cancelled')));
      req.on('error', fail);
      out.on('error', fail);

      req.on('end', () => {
        if (failed) return;
        if (!ext) ext = storedExtension(sniff(head), voice);
        if (!ext || size === 0) return fail(httpError(415, refused));
        const type = TYPES[ext];
        if (size > limitFor(type.kind, limits)) return fail(httpError(413, 'File is too large'));
        out.end(async () => {
          try {
            const file = `${id}.${ext}`;
            await rename(tmp, path.join(this.dir, file));
            resolve({ file, url: `/media/${file}`, mime: type.mime, kind: type.kind, size });
          } catch (err) {
            fail(err);
          }
        });
      });
    });
  }

  // Check a media URL that a client puts in a chat message.
  // Returns the trusted media info, or null.
  async lookup(url) {
    if (typeof url !== 'string' || !url.startsWith('/media/')) return null;
    const file = url.slice('/media/'.length);
    if (!MEDIA_NAME.test(file)) return null;
    try {
      const st = await stat(path.join(this.dir, file));
      const type = TYPES[file.split('.').pop()];
      return { url, mime: type.mime, kind: type.kind, size: st.size };
    } catch {
      return null;
    }
  }

  // Serve GET /media/<file>, with Range support.
  async serve(req, res, file) {
    if (!MEDIA_NAME.test(file)) return sendStatus(res, 404);
    const full = path.join(this.dir, file);
    let st;
    try {
      st = await stat(full);
    } catch {
      return sendStatus(res, 404);
    }
    const type = TYPES[file.split('.').pop()];
    const headers = {
      'Content-Type': type.mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };

    const range = parseRange(req.headers.range, st.size);
    if (range === 'invalid') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    if (range) {
      const { start, end } = range;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return createReadStream(full, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    createReadStream(full).pipe(res);
  }
}

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sendStatus(res, status) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(String(status));
}
