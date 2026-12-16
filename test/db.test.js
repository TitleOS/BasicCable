import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-db-'));
const { Store } = await import('../src/db.js');

test('saves do not wait for the disk; a background thread copies the log into the database', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-db-')), 'test.db');
  const store = new Store(file, { checkpointMs: 50 });
  try {
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 1, 'NORMAL');
    assert.equal(store.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint, 0, 'not on the main thread');
    store.saveSettings({ prefetchMinutes: 7 });
    for (let i = 0; i < 50 && store.checkpoints < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(store.checkpoints >= 2, 'the background thread checkpoints');
    // What the thread copied is in the database file itself: another connection reading it without the log sees it.
    const { DatabaseSync } = await import('node:sqlite');
    const left = new DatabaseSync(file).prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    assert.equal(left.log, left.checkpointed, 'nothing left to copy');
    assert.equal(store.getSettings().prefetchMinutes, 7);
  } finally {
    await store.checkpointer?.terminate();
    store.db.close();
  }
});
