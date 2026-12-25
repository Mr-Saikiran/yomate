// A WebSocket server written from scratch (RFC 6455), no dependencies.
// Based on the build-my-own tutorial
// "Building a simple websockets server from scratch".
//
// What it handles:
//   - the HTTP Upgrade handshake (Sec-WebSocket-Accept)
//   - frame parsing: masking, 7/16/64-bit lengths, fragmentation
//   - text, binary, ping, pong and close frames
//   - a payload size limit and UTF-8 checks
//   - a heartbeat that drops dead connections

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODES = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

// Build one unmasked frame. Servers must not mask their frames.
export function encodeFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, data]);
}

// Build one masked frame, the way a client does. Used by the tests.
export function encodeClientFrame(opcode, payload, fin = true) {
  const frame = encodeFrame(opcode, payload, fin);
  const headerLen = frame.length - (Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(payload ?? ''));
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const out = Buffer.alloc(frame.length + 4);
  frame.copy(out, 0, 0, headerLen);
  out[1] |= 0x80;
  mask.copy(out, headerLen);
  for (let i = headerLen; i < frame.length; i++) {
    out[i + 4] = frame[i] ^ mask[(i - headerLen) % 4];
  }
  return out;
}

export class FrameParser {
  constructor({ maxPayload = 64 * 1024 } = {}) {
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
  }

  // Add bytes. Returns the complete frames found so far.
  // Throws a ProtocolError when the bytes break the protocol.
  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const frame = this.#readFrame();
      if (!frame) break;
      frames.push(frame);
    }
    return frames;
  }

  #readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const rsv = buf[0] & 0x70;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;

    if (rsv) throw new ProtocolError(1002, 'Reserved bits set');
    if (!masked) throw new ProtocolError(1002, 'Client frames must be masked');

    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) throw new ProtocolError(1009, 'Message too big');
      len = Number(big);
      offset = 10;
    }

    const isControl = opcode >= 0x8;
    if (isControl && (!fin || len > 125)) throw new ProtocolError(1002, 'Bad control frame');
    if (len > this.maxPayload) throw new ProtocolError(1009, 'Message too big');

    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i & 3];

    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }
}

export class ProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// One WebSocket connection.
// Events: 'message' (string), 'close' (code, reason).
export class WebSocketConnection extends EventEmitter {
  constructor(socket, { maxPayload = 64 * 1024, heartbeatMs = 30000 } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.parser = new FrameParser({ maxPayload });
    this.fragments = null; // { opcode, parts: [], size }
    this.open = true;
    this.alive = true;
    this.closeSent = false;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', () => this.#finish(1006, 'Socket error'));
    socket.on('close', () => this.#finish(1006, ''));

    if (heartbeatMs > 0) {
      this.heartbeat = setInterval(() => {
        if (!this.alive) {
          this.socket.destroy();
          return;
        }
        this.alive = false;
        this.#write(OPCODES.PING, Buffer.alloc(0));
      }, heartbeatMs);
      this.heartbeat.unref?.();
    }
  }

  send(text) {
    if (!this.open) return false;
    return this.#write(OPCODES.TEXT, Buffer.from(text, 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (!this.open || this.closeSent) return;
    this.closeSent = true;
    const r = Buffer.from(String(reason).slice(0, 120), 'utf8');
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.#write(OPCODES.CLOSE, payload);
    // Give the peer a moment to answer, then hang up.
    setTimeout(() => this.socket.destroy(), 2000).unref?.();
    this.socket.end();
  }

  #write(opcode, payload) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    return this.socket.write(encodeFrame(opcode, payload));
  }

  // Feed raw bytes (used for bytes that arrived with the upgrade request).
  feed(chunk) {
    this.#onData(chunk);
  }

  #onData(chunk) {
    let frames;
    try {
      frames = this.parser.push(chunk);
    } catch (err) {
      this.close(err.code || 1002, err.message);
      return;
    }
    for (const frame of frames) {
      if (!this.open) return;
      this.#onFrame(frame);
    }
  }

  #onFrame({ fin, opcode, payload }) {
    this.alive = true;
    switch (opcode) {
      case OPCODES.PING:
        this.#write(OPCODES.PONG, payload);
        return;
      case OPCODES.PONG:
        return;
      case OPCODES.CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (!this.closeSent) {
          this.closeSent = true;
          this.#write(OPCODES.CLOSE, payload.subarray(0, 2));
        }
        this.socket.end();
        this.#finish(code, payload.subarray(2).toString('utf8'));
        return;
      }
      case OPCODES.TEXT:
      case OPCODES.BINARY:
        if (this.fragments) return this.close(1002, 'Expected continuation frame');
        if (fin) return this.#deliver(opcode, payload);
        this.fragments = { opcode, parts: [payload], size: payload.length };
        return;
      case OPCODES.CONTINUATION: {
        if (!this.fragments) return this.close(1002, 'Unexpected continuation frame');
        this.fragments.size += payload.length;
        if (this.fragments.size > this.maxPayload) return this.close(1009, 'Message too big');
        this.fragments.parts.push(payload);
        if (fin) {
          const { opcode: op, parts } = this.fragments;
          this.fragments = null;
          this.#deliver(op, Buffer.concat(parts));
        }
        return;
      }
      default:
        this.close(1002, 'Unknown opcode');
    }
  }

  #deliver(opcode, payload) {
    if (opcode === OPCODES.BINARY) {
      // The chat protocol is text only. Files go over HTTP uploads.
      this.close(1003, 'Binary messages are not supported');
      return;
    }
    let text;
    try {
      text = utf8.decode(payload);
    } catch {
      this.close(1007, 'Invalid UTF-8');
      return;
    }
    this.emit('message', text);
  }

  #finish(code, reason) {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.heartbeat);
    this.emit('close', code, reason);
  }
}

// Answer an HTTP 'upgrade' request. Returns a WebSocketConnection, or null
// when the request is refused (the socket is then answered and closed).
export function handleUpgrade(req, socket, head, { allowOrigin, ...options } = {}) {
  const reject = (status, text) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    return null;
  };

  const key = req.headers['sec-websocket-key'];
  const upgrade = (req.headers.upgrade || '').toLowerCase();
  if (req.method !== 'GET' || upgrade !== 'websocket' || !key) return reject(400, 'Bad Request');
  if (req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nContent-Length: 0\r\n\r\n');
    return null;
  }
  if (allowOrigin && !allowOrigin(req.headers.origin)) return reject(403, 'Forbidden');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );

  const ws = new WebSocketConnection(socket, options);
  if (head && head.length) ws.feed(head);
  return ws;
}
