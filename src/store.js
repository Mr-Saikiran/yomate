// Chat history store: an append-only log, in the style of Bitcask.
// Based on the build-my-own tutorials
// "Build your own fast, persistent KV store" and "Let's Build a Simple Database".
//
// File format: one record per line.
//   <crc32 as 8 hex chars> <JSON message>\n
//
// On start the log is read once. For each room we keep, in memory, only the
// id, byte offset and length of every message. A page of history is read
// from disk with positioned reads. If the last line was cut off by a crash,
// it fails the CRC check and the file is truncated back to the last good record.

import { open, mkdir } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import path from 'node:path';

export class MessageStore {
  constructor(dir) {
    this.file = path.join(dir, 'messages.log');
    this.dir = dir;
    this.rooms = new Map(); // room -> [{ id, offset, length }]
    this.nextId = 1;
    this.size = 0;
    this.handle = null;
    this.queue = Promise.resolve();
  }

  async open() {
    await mkdir(this.dir, { recursive: true });
    this.handle = await open(this.file, 'a+');
    await this.#replay();
    return this;
  }

  async close() {
    await this.queue;
    await this.handle?.close();
    this.handle = null;
  }

  async #replay() {
    const { size } = await this.handle.stat();
    const chunkSize = 1 << 20;
    let pos = 0;
    let goodEnd = 0;
    let carry = Buffer.alloc(0);
    let carryStart = 0;

    while (pos < size) {
      const buf = Buffer.alloc(Math.min(chunkSize, size - pos));
      const { bytesRead } = await this.handle.read(buf, 0, buf.length, pos);
      pos += bytesRead;
      let data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      let lineStart = 0;
      let nl;
      while ((nl = data.indexOf(0x0a, lineStart)) !== -1) {
        const line = data.subarray(lineStart, nl);
        const offset = carryStart + lineStart;
        const msg = decodeRecord(line);
        if (!msg) {
          // A broken record. Everything after it is dropped.
          await this.#truncate(goodEnd);
          return;
        }
        this.#index(msg, offset, nl - lineStart + 1);
        goodEnd = offset + nl - lineStart + 1;
        lineStart = nl + 1;
      }
      carry = Buffer.from(data.subarray(lineStart));
      carryStart += lineStart;
    }
    if (goodEnd !== size) await this.#truncate(goodEnd);
    this.size = goodEnd;
  }

  async #truncate(length) {
    await this.handle.truncate(length);
    this.size = length;
  }

  #index(msg, offset, length) {
    let list = this.rooms.get(msg.room);
    if (!list) this.rooms.set(msg.room, (list = []));
    list.push({ id: msg.id, offset, length });
    if (msg.id >= this.nextId) this.nextId = msg.id + 1;
  }

  // Store a message. Gives it an id and a timestamp. Returns the stored message.
  append(fields) {
    const msg = { id: this.nextId++, ts: Date.now(), ...fields };
    const line = encodeRecord(msg);
    const write = this.queue.then(async () => {
      const offset = this.size;
      await this.handle.write(line, 0, line.length, null);
      await this.handle.datasync();
      this.size += line.length;
      this.#index(msg, offset, line.length);
      return msg;
    });
    // Keep the queue alive after a failed write.
    this.queue = write.catch(() => {});
    return write;
  }

  // Messages of a room, oldest first. With `before`, only messages with a
  // smaller id. Returns { messages, hasMore }.
  async history(room, { before = Infinity, limit = 50 } = {}) {
    const list = this.rooms.get(room) || [];
    let end = list.length;
    if (before !== Infinity) {
      // Ids grow, so binary search for the first id >= before.
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].id < before) lo = mid + 1;
        else hi = mid;
      }
      end = lo;
    }
    const start = Math.max(0, end - limit);
    const slice = list.slice(start, end);
    const messages = await Promise.all(
      slice.map(async ({ offset, length }) => {
        const buf = Buffer.alloc(length);
        await this.handle.read(buf, 0, length, offset);
        return decodeRecord(buf.subarray(0, length - 1));
      }),
    );
    return { messages: messages.filter(Boolean), hasMore: start > 0 };
  }

  roomList() {
    return [...this.rooms.entries()].map(([name, list]) => ({ name, count: list.length }));
  }
}

export function encodeRecord(msg) {
  const json = Buffer.from(JSON.stringify(msg), 'utf8');
  const crc = (crc32(json) >>> 0).toString(16).padStart(8, '0');
  return Buffer.concat([Buffer.from(crc + ' '), json, Buffer.from('\n')]);
}

export function decodeRecord(line) {
  if (line.length < 10 || line[8] !== 0x20) return null;
  const json = line.subarray(9);
  const crc = (crc32(json) >>> 0).toString(16).padStart(8, '0');
  if (crc !== line.subarray(0, 8).toString('latin1')) return null;
  try {
    return JSON.parse(json.toString('utf8'));
  } catch {
    return null;
  }
}
