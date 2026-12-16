// Copies the database's write-ahead log into the database file, on a thread of its own. That copy waits for
// the disk to confirm the write, which takes seconds on a busy disk (a VM host taking backups); done on the main
// thread, it would hold up everything else, the video sent to viewers included.

import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(workerData.file);
db.exec('PRAGMA busy_timeout = 10000');
const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');

setInterval(() => {
  try {
    const r = checkpoint.get();
    parentPort.postMessage({ ok: true, pages: r.log, copied: r.checkpointed });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e.message });
  }
}, workerData.everyMs);
