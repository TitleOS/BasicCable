import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-api-'));
process.env.HLS_DIR = path.join(process.env.DATA_DIR, 'hls');
const { store } = await import('../src/db.js');
const { ops, registerApi } = await import('../src/api.js');
const { Router } = await import('../src/http.js');
const { resolveChannel } = await import('../src/mcp.js');
store.saveSettings({ metaAddon: 'http://127.0.0.1:9' }); // no lookups in a test

const router = new Router();
registerApi(router);
const call = async (method, url) => {
  const m = router.match(method, url);
  let status = null;
  await m.route.handler({ headers: {} }, { writeHead(s) { status = s; }, end() {} }, m.params);
  return status;
};

test('a pool entry or time slot is only deleted through its own channel', async () => {
  const a = store.createChannel({ name: 'A' });
  const b = store.createChannel({ name: 'B' });
  const src = store.addSource(b.id, { kind: 'series', ref: 'tt1', name: 'Show' });
  const slot = store.addSlot(b.id, { days: '1', start: '20:00', minutes: 60, content: { kind: 'pool', ref: '', name: 'Pool' }, play_order: 'sequential' });
  await assert.rejects(() => call('DELETE', `/api/channels/${a.id}/sources/${src.id}`), { status: 404 });
  await assert.rejects(() => call('DELETE', `/api/channels/${a.id}/slots/${slot.id}`), { status: 404 });
  assert.equal(store.listSources(b.id).length, 1);
  assert.equal(store.listSlots(b.id).length, 1);
  assert.equal(await call('DELETE', `/api/channels/${b.id}/sources/${src.id}`), 200);
  assert.equal(await call('DELETE', `/api/channels/${b.id}/slots/${slot.id}`), 200);
  assert.equal(store.listSources(b.id).length + store.listSlots(b.id).length, 0);
});

test('a backup with a setting that can\'t be used is refused before anything changes', async () => {
  const names = () => store.listChannels().map((c) => c.name).join();
  const before = names();
  const backup = { app: 'basiccable', version: 1, channels: [{ name: 'Restored', sources: [], slots: [] }], settings: { timezone: 'Not/AZone', prefetchMinutes: 33 } };
  await assert.rejects(() => ops.importBackup(backup, { replace: true, includeSettings: true }), /Unknown timezone/);
  assert.equal(names(), before);
  assert.notEqual(store.getSettings().prefetchMinutes, 33);
  // Without its settings, or with good ones, it goes in.
  backup.settings.timezone = 'Europe/London';
  const r = await ops.importBackup(backup, { replace: true, includeSettings: true });
  assert.deepEqual([r.imported, r.settings], [1, true]);
  assert.equal(names(), 'Restored');
  assert.equal(store.getSettings().timezone, 'Europe/London');
});

test('channels are found by number or name, also when the name starts with "Ch" or "Channel"', () => {
  for (const [number, name] of [[41, 'Cheers'], [42, 'Eers Radio'], [43, 'Christmas'], [44, 'Channel Zero'], [45, 'Zero Hour'], [46, 'The 90s']]) store.createChannel({ name, number });
  const find = (ref) => resolveChannel(ref).name;
  assert.equal(find('Cheers'), 'Cheers');
  assert.equal(find('christmas'), 'Christmas');
  assert.equal(find('Channel Zero'), 'Channel Zero');
  assert.equal(find('channel cheers'), 'Cheers');
  for (const ref of [43, '43', 'ch 43', 'ch43', 'Channel 43', 'channel #43', '#43']) assert.equal(find(ref), 'Christmas', String(ref));
  assert.equal(find('90s'), 'The 90s');
  assert.throws(() => find('Chess'), /No channel matches/);
});
