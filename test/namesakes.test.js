// Shows that share a name. The release names are what Comet and Torrentio answered for the Australian The Office.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-namesakes-'));
const { store } = await import('../src/db.js');
const { findStreams, clearStreams } = await import('../src/picker.js');
const { countriesOf, isOthersCountry } = await import('../src/titlematch.js');

const US = 'tt0386676', AU = 'tt10193026', UK = 'tt0290978';
const show = (id, releaseInfo, country, popularity, titles) => ({ id, popularity, type: 'series', name: 'The Office', releaseInfo, country,
  videos: titles.map((name, i) => ({ id: `${id}:1:${i + 1}`, season: 1, number: i + 1, name })) });
const SHOWS = {
  [US]: show(US, '2005–2013', 'United States', 5.49, ['Pilot', 'Diversity Day']),
  [UK]: show(UK, '2001–2003', 'United Kingdom', 0.47, ['Downsize', 'Work Experience']),
  [AU]: show(AU, '2024', 'United States, Australia, New Zealand', 0.13, ['IRL', 'The Wake']),
  tt39009090: show('tt39009090', '2024', '', undefined, []),
};
const FILES = [
  'The.Office.US.S01E01.Superfan.Extended.FANSUB.VOSTFR.1080p.WEB-DL.x264.mkv',
  'The Office  Superfan Episodes S01e01 Pilot (Extended Cut) 1080p.mp4',
  'The.Office.S01E01.Pilot.MULTi.1080p.HMAX.WEB-DL.H264-Mixio.mkv',
  'The Office (US) - S01E01 - 1080p.mp4',
  'The Office (UK) 1x01 1080p.avi',
  'S01E01 Pilot.mp4',
  'The.Office.S01E01.1080p.HDTV.X264-MRSK.mkv',
  'The.Office.AU.S01E01.IRL.1080p.AMZN.WEB-DL.DDP5.1.H.264-FLUX.mkv',
  'The.Office.AU.S01E01.720p.AMZN.WEBRip.x264-GalaxyTV.mkv',
  'The.Office.2024.S01E01.1080p.WEB.h264-EDITH.mkv',
  'The.Office.Superfan.S01E01.1080p.WEB.mkv',
];
let catalogUp = true;
const asked = [];
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url);
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (url.includes('/stream/')) {
    return send({ streams: FILES.map((f, i) => ({ name: '[TB⚡] Comet', description: `📄 ${f}`, url: `https://cdn.example/${i}`, behaviorHints: { filename: f } })) });
  }
  asked.push(url);
  if (!catalogUp) return res.writeHead(404).end();
  if (url.includes('/catalog/')) return send({ metas: Object.values(SHOWS) });
  send({ meta: SHOWS[url.match(/tt\d+/)[0]] });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
store.saveSettings({ streamAddons: [`${base}/manifest.json`], metaAddon: base, preferKeywords: ['Superfan'], blockKeywords: [] });
after(() => server.close());

const find = async (id) => {
  clearStreams();
  const list = await findStreams({ type: 'series', meta_id: id, video_id: `${id}:1:1`, title: 'The Office' }, { id: 970, resolution: 1080, fallback: 'lower', options: {} });
  return list.map((c) => FILES.indexOf(c.stream.behaviorHints.filename));
};

test('a country points at the show that is only from there', () => {
  assert.deepEqual(countriesOf('United States, Australia, France'), ['US', 'AU', 'france']);
  assert.deepEqual(countriesOf('USA, UK'), ['US', 'UK']);
  assert.deepEqual(countriesOf(undefined), []);
  const us = { countries: ['US'], years: [2005, 2013] }, au = { countries: ['US', 'AU'], years: [2024, 2024] };
  assert.equal(isOthersCountry('US', { ...au, others: [us] }), true);
  assert.equal(isOthersCountry('AU', { ...au, others: [us] }), false);
  assert.equal(isOthersCountry('AU', { ...us, others: [au] }), true);
  assert.equal(isOthersCountry('US', { ...us, others: [au] }), false);
  assert.equal(isOthersCountry('UK', { ...us, others: [au] }), false, 'no show we know of is from there');
  assert.equal(isOthersCountry('US', { ...us, countries: [], others: [au] }), false, 'our own country is unknown');
  // A coproduction isn't taken for a newer show of that name ("Queer as Folk" 2000 and 2022).
  assert.equal(isOthersCountry('US', { countries: ['CA', 'US'], years: [2000, 2005], others: [{ countries: ['US'], years: [2022, 2022] }] }), false);
});

test('the Australian The Office plays its own files, not the American Superfan ones', async () => {
  assert.deepEqual(await find(AU), [7, 9, 8, 6, 10], 'its own first, at any resolution; the ones that do not say come last');
});

test('the American The Office still prefers Superfan, and gets no Australian or British files', async () => {
  assert.deepEqual(await find(US), [0, 1, 10, 2, 3, 6, 5]);
});

test('the British one too', async () => {
  assert.deepEqual(await find(UK), [4, 6, 10]);
});

test('without a catalog, what is known so far is used', async () => {
  catalogUp = false;
  try {
    assert.deepEqual(await find(AU), [7, 9, 8, 6, 10], 'kept from before');
    store.db?.exec?.('DELETE FROM meta_cache');
    assert.ok((await find(US)).length >= 6, 'still plays');
  } finally { catalogUp = true; }
});
