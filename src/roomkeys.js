// Node server: room password hashes, kept in DATA_DIR/rooms.json.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

export class RoomKeys {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'rooms.json');
    try {
      this.keys = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      this.keys = {};
    }
  }
  get(room) {
    return Object.hasOwn(this.keys, room) ? this.keys[room] : null;
  }
  // Store a record only if the room has none; return the stored record.
  setIfMissing(room, record) {
    if (this.get(room)) return this.get(room);
    this.keys[room] = record;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.keys), { mode: 0o600 });
    renameSync(tmp, this.file);
    return record;
  }
}
