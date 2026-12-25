import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MessageStore } from '../src/store.js';

const tempDir = () => mkdtemp(path.join(tmpdir(), 'yomate-store-'));

test('messages survive a restart and are paged per room', async () => {
  const dir = await tempDir();
  let store = await new MessageStore(dir).open();
  for (let i = 1; i <= 120; i++) await store.append({ room: i % 2 ? 'odd' : 'even', user: 'u', kind: 'text', text: `m${i}` });
  await store.close();

  store = await new MessageStore(dir).open();
  const page = await store.history('odd', { limit: 50 });
  assert.equal(page.messages.length, 50);
  assert.equal(page.hasMore, true);
  assert.equal(page.messages.at(-1).text, 'm119');
  const older = await store.history('odd', { before: page.messages[0].id, limit: 50 });
  assert.equal(older.messages.length, 10);
  assert.equal(older.hasMore, false);
  assert.equal(older.messages[0].text, 'm1');

  const next = await store.append({ room: 'even', user: 'u', kind: 'text', text: 'new' });
  assert.equal(next.id, 121);
  assert.deepEqual(store.roomList().sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'even', count: 61 },
    { name: 'odd', count: 60 },
  ]);
  await store.close();
});

test('a half-written last record is dropped on start', async () => {
  const dir = await tempDir();
  let store = await new MessageStore(dir).open();
  await store.append({ room: 'r', user: 'u', kind: 'text', text: 'kept' });
  await store.close();
  await appendFile(path.join(dir, 'messages.log'), '0badc0de {"id":2,"room":"r"');

  store = await new MessageStore(dir).open();
  const { messages } = await store.history('r');
  assert.deepEqual(messages.map((m) => m.text), ['kept']);
  const raw = await readFile(path.join(dir, 'messages.log'), 'utf8');
  assert.equal(raw.split('\n').filter(Boolean).length, 1);
  await store.append({ room: 'r', user: 'u', kind: 'text', text: 'after' });
  assert.deepEqual((await store.history('r')).messages.map((m) => m.text), ['kept', 'after']);
  await store.close();
});
