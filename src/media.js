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

export const TYPES = {
  jpg: { mime: 'image/jpeg', kind: 'image' },
  png: { mime: 'image/png', kind: 'image' },
  gif: { mime: 'image/gif', kind: 'image' },
  webp: { mime: 'image/webp', kind: 'image' },
  mp4: { mime: 'video/mp4', kind: 'video' },
  mov: { mime: 'video/quicktime', kind: 'video' },
  webm: { mime: 'video/webm', kind: 'video' },
};

export const MEDIA_NAME = /^[a-f0-9]{32}\.(jpg|png|gif|webp|mp4|mov|webm)$/;

// Look at the first bytes of a file and return its extension, or null.
export function sniff(buf) {
  const ascii = (start, end) => buf.subarray(start, end).toString('latin1');
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  if (buf.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'qt  ') return 'mov';
    return 'mp4'; // isom, mp41, mp42, avc1, M4V, 3gp... all play as mp4
  }
  return null;
}

export class MediaStore {
  constructor(dir, { maxImageBytes, maxVideoBytes }) {
    this.dir = dir;
    this.tmpDir = path.join(dir, 'tmp');
    this.maxImageBytes = maxImageBytes;
    this.maxVideoBytes = maxVideoBytes;
  }

  async init() {
    await mkdir(this.tmpDir, { recursive: true });
    return this;
  }

  // Stream a request body to disk. Resolves to { file, url, mime, kind, size },
  // or rejects with an Error that has an HTTP `status`.
  save(req) {
    const declared = Number(req.headers['content-length']);
    const hardLimit = Math.max(this.maxImageBytes, this.maxVideoBytes);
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
          if (head.length >= 16 || size >= 16) {
            ext = sniff(head);
            if (!ext) return fail(httpError(415, 'Only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are allowed'));
          }
        }
        const limit = ext && TYPES[ext].kind === 'image' ? this.maxImageBytes : hardLimit;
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
        if (!ext) ext = sniff(head);
        if (!ext || size === 0) return fail(httpError(415, 'Only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are allowed'));
        const type = TYPES[ext];
        const limit = type.kind === 'image' ? this.maxImageBytes : this.maxVideoBytes;
        if (size > limit) return fail(httpError(413, 'File is too large'));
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

// Parse a single "bytes=a-b" range. Returns null (no range), 'invalid', or { start, end }.
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multiple ranges or another unit: send the whole file
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return 'invalid';
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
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
