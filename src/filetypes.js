// File types allowed in the chat, found from the file's first bytes.
// No Node APIs here: this file is shared with the Cloudflare Worker.

export const TYPES = {
  jpg: { mime: 'image/jpeg', kind: 'image' },
  png: { mime: 'image/png', kind: 'image' },
  gif: { mime: 'image/gif', kind: 'image' },
  webp: { mime: 'image/webp', kind: 'image' },
  mp4: { mime: 'video/mp4', kind: 'video' },
  mov: { mime: 'video/quicktime', kind: 'video' },
  webm: { mime: 'video/webm', kind: 'video' },
  // Voice messages
  weba: { mime: 'audio/webm', kind: 'audio' },
  m4a: { mime: 'audio/mp4', kind: 'audio' },
  ogg: { mime: 'audio/ogg', kind: 'audio' },
};

export const MEDIA_NAME = /^[a-f0-9]{32}\.(jpg|png|gif|webp|mp4|mov|webm|weba|m4a|ogg)$/;

export const UPLOAD_ERROR = 'Only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are allowed';
export const VOICE_ERROR = 'Voice messages must be WebM, MP4 or Ogg audio';

// The extension to store an upload under, or null to refuse it.
// Voice uploads (POST /api/upload?type=voice) keep only audio containers and
// are stored with an audio extension, so they are served as audio.
export function storedExtension(sniffed, voice) {
  if (!sniffed) return null;
  if (voice) return { webm: 'weba', mp4: 'm4a', mov: 'm4a', ogg: 'ogg' }[sniffed] || null;
  return sniffed;
}

// Size limit for a kind. limits: { image, video, audio } in bytes.
export function limitFor(kind, limits) {
  return limits[kind] ?? 0;
}

// Look at the first bytes of a file (a Buffer or Uint8Array) and return its
// extension, or null.
export function sniff(buf) {
  const ascii = (start, end) => String.fromCharCode(...buf.subarray(start, end));
  const starts = (bytes) => buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);
  if (starts([0xff, 0xd8, 0xff])) return 'jpg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (buf.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (starts([0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  if (buf.length >= 4 && ascii(0, 4) === 'OggS') return 'ogg';
  if (buf.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'qt  ') return 'mov';
    return 'mp4'; // isom, mp41, mp42, avc1, M4V, 3gp... all play as mp4
  }
  return null;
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
