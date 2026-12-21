import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-picker-'));
const { parseResolution, resolutionOrder, rankStreams, addonBase, animatedNames } = await import('../src/picker.js');

const s = (name, title, extra = {}) => ({ name, title, url: `https://cdn.example/${encodeURIComponent(title)}`, ...extra });

test('parseResolution reads common labels', () => {
  assert.equal(parseResolution('Torrentio\n4k'), 2160);
  assert.equal(parseResolution('Show.S01E01.2160p.WEB'), 2160);
  assert.equal(parseResolution('[RD+] Torrentio\n1080p'), 1080);
  assert.equal(parseResolution('Show 720p HDTV'), 720);
  assert.equal(parseResolution('Show 480p'), 480);
  assert.equal(parseResolution('Show REMUX AVC DTS-HD MA'), null);
});

test('resolutionOrder: target first, then next lower (or higher)', () => {
  assert.deepEqual(resolutionOrder(1080, 'lower'), [1080, 720, 576, 480, 1440, 2160]);
  assert.deepEqual(resolutionOrder(1080, 'higher'), [1080, 1440, 2160, 720, 576, 480]);
  assert.deepEqual(resolutionOrder(2160, 'lower'), [2160, 1440, 1080, 720, 576, 480]);
});

const streams = [
  s('[RD download] Torrentio\n1080p', 'Show 1080p uncached'),
  { name: 'Torrentio\n1080p', title: 'Show 1080p torrent', infoHash: 'a'.repeat(40) },
  s('[RD+] Torrentio\n2160p', 'Show 2160p WEB-DL'),
  s('[RD+] Torrentio\n720p', 'Show 720p WEB-DL'),
  s('[RD+] Torrentio\n480p', 'Show 480p DVDRip'),
  s('[RD+] Torrentio\n1080p', 'Show 1080p HDCAM'),
];

test('rankStreams never offers an addon\'s "Sync" button as a release', () => {
  const sync = { name: '[AD🔄] Comet Sync', description: 'Sync debrid account library now.\nSelect this stream, then retry.', url: 'https://comet.example/cfg/debrid-sync/alldebrid' };
  const real = s('[RD+] Comet\n1080p', 'In.Sync.S01E01.1080p.WEB-DL');
  assert.deepEqual(rankStreams([sync, real], { resolution: 1080, fallback: 'lower', options: {} }).map((r) => r.stream), [real]);
});

test('rankStreams uses only cached direct links and skips junk', () => {
  const ranked = rankStreams(streams, { resolution: 1080, fallback: 'lower', options: {} });
  assert.deepEqual(ranked.map((r) => r.resolution), [720, 480, 2160]);
});

test('rankStreams picks the exact target when available', () => {
  const ranked = rankStreams([...streams, s('[RD+] Torrentio\n1080p', 'Show 1080p BluRay')], { resolution: 1080, fallback: 'lower', options: {} });
  assert.equal(ranked[0].resolution, 1080);
  assert.match(ranked[0].label, /BluRay/);
});

test('rankStreams falls back upwards when asked', () => {
  const ranked = rankStreams(streams, { resolution: 1080, fallback: 'higher', options: {} });
  assert.equal(ranked[0].resolution, 2160);
});

test('rankStreams deprioritises Dolby Vision and honours excluded keywords', () => {
  const list = [s('[RD+] T\n2160p', 'Show 2160p DV'), s('[RD+] T\n2160p', 'Show 2160p HDR10 x265')];
  assert.match(rankStreams(list, { resolution: 2160, options: {} })[0].label, /HDR10/);
  assert.equal(rankStreams(list, { resolution: 2160, options: { excludeKeywords: ['x265'] } }).length, 1);
});

test('addonBase strips manifest and stremio scheme', () => {
  assert.equal(addonBase('stremio://torrentio.strem.fun/realdebrid=abc/manifest.json'), 'https://torrentio.strem.fun/realdebrid=abc');
  assert.equal(addonBase('https://x.example/abc/manifest.json/'), 'https://x.example/abc');
});

test('preferred keywords (e.g. Superfan) win over resolution, then resolution decides among them', () => {
  const list = [
    s('[RD+] T\n1080p', 'The.Office.US.S02E01.1080p.WEB-DL'),
    s('[RD+] T\n720p', 'The.Office.US.S02E01.Superfan.Episodes.720p.PCOK.WEB-DL'),
    s('[RD+] T\n480p', 'The Office S02E01 SUPERFAN 480p'),
  ];
  const ranked = rankStreams(list, { resolution: 1080, fallback: 'lower', options: {} }, ['Superfan']);
  assert.deepEqual(ranked.map((r) => r.resolution), [720, 480, 1080]);
  assert.equal(ranked[0].preferred, true);
  assert.equal(ranked[2].preferred, false);
  // Without preferences the plain 1080p release is first again.
  assert.equal(rankStreams(list, { resolution: 1080, options: {} })[0].resolution, 1080);
});

test('prefetch lookups are spaced 3 to 30 seconds apart', async () => {
  const { staggerDelay } = await import('../src/prefetch.js');
  assert.equal(staggerDelay(0), 3000);
  assert.equal(staggerDelay(1), 30000);
  for (let i = 0; i < 100; i++) {
    const d = staggerDelay();
    assert.ok(d >= 3000 && d <= 30000, `delay ${d}`);
  }
});

test('blacklisted release words (whole words) and CAM/TVSYNC releases are never used', () => {
  const list = [
    s('[RD+] T\n2160p', 'Star Wars (1977) [2160p] [4K] [BluRay] [5.1] [YTS.MX]'),
    s('[RD+] T\n1080p', 'Star.Wars.1977.1080p.BluRay.x264-YIFY'),
    s('[RD+] T\n1080p', 'Star Wars 1977 1080p TVSYNC'),
    s('[RD+] T\n1080p', 'Star Wars 1977 1080p TV-Sync AAC'),
    s('[RD+] T\n1080p', 'Star.Wars.1977.HQCAM.1080p'),
    s('[RD+] T\n1080p', 'Star.Wars.Knights.1977.1080p.BluRay-GROUP'),
  ];
  const ranked = rankStreams(list, { resolution: 1080, options: {} }, [], ['YIFY', 'YTS']);
  assert.equal(ranked.length, 1);
  assert.match(ranked[0].label, /Knights/, '"YTS" must not match inside "Knights"');
  // Without a blacklist only the CAM/TVSYNC ones go.
  assert.equal(rankStreams(list, { resolution: 1080, options: {} }).length, 3);
});

test('HDR preferences reorder releases of the same resolution only', () => {
  const list = [
    s('[RD+] T\n2160p', 'Movie 2160p WEB-DL SDR'),
    s('[RD+] T\n2160p', 'Movie 2160p HLG'),
    s('[RD+] T\n2160p', 'Movie 2160p HDR10+ x265'),
    s('[RD+] T\n2160p', 'Movie 2160p DV'),
    s('[RD+] T\n1080p', 'Movie 1080p HDR'),
  ];
  const order = (options) => rankStreams(list, { resolution: 2160, options }).map((r) => `${r.resolution}:${r.hdr || 'sdr'}`);
  assert.deepEqual(order({}), ['2160:sdr', '2160:hlg', '2160:hdr10', '2160:dv', '1080:hdr10']);
  assert.deepEqual(order({ preferHdr: true }), ['2160:hlg', '2160:hdr10', '2160:sdr', '2160:dv', '1080:hdr10']);
  assert.deepEqual(order({ preferHdr10: true }), ['2160:hdr10', '2160:sdr', '2160:hlg', '2160:dv', '1080:hdr10']);
  assert.deepEqual(order({ preferHdr: true, preferHdr10: true }), ['2160:hdr10', '2160:hlg', '2160:sdr', '2160:dv', '1080:hdr10']);
  // Dolby Vision counts as HDR once the channel stops avoiding it.
  assert.deepEqual(order({ preferHdr: true, avoidDolbyVision: false }), ['2160:hlg', '2160:hdr10', '2160:dv', '2160:sdr', '1080:hdr10']);
  // "HDRip" is a rip name, not HDR.
  assert.equal(rankStreams([s('[RD+] T\n720p', 'Movie HDRip 720p')], { resolution: 720, options: {} })[0].hdr, null);
});

test('an addon answering with only a notice counts as failed, and a partial outage is never "unplayable"', async () => {
  const http = await import('node:http');
  const { store } = await import('../src/db.js');
  const { findStreams, isNoticeOnly, forgetStream, clearStreams } = await import('../src/picker.js');
  assert.equal(isNoticeOnly([{ name: '[TB] Torrentio', title: '⚠️ Rate limit exceeded, try again later' }]), true);
  assert.equal(isNoticeOnly([{ name: '[TB] Torrentio', title: 'Too many requests', url: 'https://x/notice.mp4' }]), true);
  assert.equal(isNoticeOnly([{ name: '[TB+] Torrentio\n1080p', title: 'Obscure.Movie.1080p.mkv', url: 'https://x/a.mkv' }]), false);
  assert.equal(isNoticeOnly([]), false);

  let torrentio = 'notice';
  let comet = 'empty';
  const hits = { t: 0, c: 0 };
  const server = http.createServer((req, res) => {
    const isT = req.url.startsWith('/t/');
    hits[isT ? 't' : 'c']++;
    const mode = isT ? torrentio : comet;
    const streams = mode === 'sync' ? [
      { name: '[TB🔄] Comet Sync', description: 'Sync debrid account library now.\nSelect this stream, then retry this title in a few seconds.', url: `${base}/c/debrid-sync/torbox` },
      { name: '[AD🔄] Comet Sync', description: 'Sync debrid account library now.\nSelect this stream, then retry this title in a few seconds.', url: `${base}/c/debrid-sync/alldebrid` },
      { name: '[AD⬇️] Comet 1080p', description: 'Movie.1080p.mkv', url: 'https://cdn.example/not-cached.mkv' },
    ] : mode === 'notice' ? [{ name: '[TB] Torrentio', title: '⚠️ Rate limit exceeded' }]
      : mode === 'good' ? [{ name: '[TB+] X\n2160p', title: 'Movie.2160p.HDR.mkv', url: 'https://cdn.example/a.mkv' }] : [];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ streams }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  store.saveSettings({ streamAddons: [`${base}/t/manifest.json`, `${base}/c/manifest.json`] });
  const channel = { id: 901, resolution: 2160, options: {} };
  const item = { type: 'movie', video_id: 'tt3748528' };
  try {
    // Torrentio rate-limited, Comet has nothing: an outage to retry, not a title to skip.
    await assert.rejects(() => findStreams(item, channel), /addons? failed .*trying again later/);
    // Comet's "Sync" entries are buttons for a person, not releases: still an outage.
    comet = 'sync';
    await assert.rejects(() => findStreams(item, channel), (e) => /addons? failed .*trying again later/.test(e.message) && e.othersMayPlay === true);
    torrentio = 'empty';
    assert.deepEqual(await findStreams({ ...item, video_id: 'tt3748529' }, channel), [], 'with every addon answering, there is simply nothing');
    torrentio = 'notice';
    // Comet has something: use it, but don't keep this partial answer for hours.
    comet = 'good';
    assert.equal((await findStreams(item, channel)).length, 1);
    // A release that would not open is left out of the next partial answer too.
    forgetStream(item, channel, 'https://cdn.example/a.mkv');
    await assert.rejects(() => findStreams(item, channel), /trying again later/);
    clearStreams(channel.id);
    const before = hits.t;
    await findStreams(item, channel);
    assert.equal(hits.t, before + 1, 'asked the addons again: the partial answer was not cached');
    // Both healthy: cached as usual.
    torrentio = 'good';
    await findStreams(item, channel);
    const after = hits.t;
    await findStreams(item, channel);
    assert.equal(hits.t, after, 'a full answer is cached');
  } finally {
    server.close();
    store.saveSettings({ streamAddons: [] });
  }
});

test('an addon that refuses requests (HTTP 429) rests, longer each time, while the others carry on', async (t) => {
  const http = await import('node:http');
  const { store } = await import('../src/db.js');
  const { findStreams } = await import('../src/picker.js');
  const { ops } = await import('../src/api.js');
  let refuse = true;
  const hits = { t: 0, c: 0 };
  const serve = (key) => new Promise((r) => {
    const s = http.createServer((req, res) => {
      if (req.url.endsWith('/manifest.json')) return res.end(JSON.stringify({ name: key, resources: ['stream'] }));
      hits[key]++;
      if (key === 't' && refuse) return res.writeHead(429).end();
      res.end(JSON.stringify({ streams: [{ name: '[TB+] X\n1080p', title: 'Movie.1080p.mkv', url: `https://cdn.example/${key}.mkv` }] }));
    });
    s.listen(0, '127.0.0.1', () => r(s));
  });
  const [torrentio, comet] = [await serve('t'), await serve('c')];
  const T = `http://127.0.0.1:${torrentio.address().port}`;
  // Two entries for the refusing addon, as with one per debrid account.
  store.saveSettings({ streamAddons: [`${T}/alldebrid/manifest.json`, `http://127.0.0.1:${comet.address().port}/manifest.json`, `${T}/torbox/manifest.json`] });
  const channel = { id: 905, resolution: 1080, options: {} };
  let n = 0;
  const look = async () => { hits.t = hits.c = 0; const l = await findStreams({ type: 'movie', video_id: `tt99900${++n}` }, channel); return [hits.t, hits.c, l.length]; };
  const MIN = 60000;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    assert.deepEqual(await look(), [2, 1, 1], 'both entries refused at once');
    for (const rest of [15, 30, 60, 120, 120]) {
      assert.deepEqual(await look(), [0, 1, 1], 'resting: only the other addon is asked');
      t.mock.timers.tick(rest * MIN - 1000);
      assert.equal((await look())[0], 0, `still resting just before ${rest} minutes`);
      t.mock.timers.tick(2000);
      assert.equal((await look())[0], 2, `asked again after ${rest} minutes`);
    }
    // Testing it in Settings asks it anyway: no use while it refuses, and an answer ends the rest.
    assert.match((await ops.testAddon(`${T}/torbox/manifest.json`)).error, /HTTP 429/);
    assert.equal((await look())[0], 0);
    refuse = false;
    assert.equal((await ops.testAddon(`${T}/torbox/manifest.json`)).playable, 1);
    assert.deepEqual(await look(), [2, 1, 3]);
    // Refusing again later starts from 15 minutes.
    refuse = true;
    await look();
    t.mock.timers.tick(16 * MIN);
    refuse = false;
    assert.deepEqual(await look(), [2, 1, 3], 'back by itself');
  } finally {
    torrentio.close();
    comet.close();
    store.saveSettings({ streamAddons: [] });
  }
});

test('findStreams drops releases that name another title the server plays', async () => {
  const http = await import('node:http');
  const { store } = await import('../src/db.js');
  const { findStreams } = await import('../src/picker.js');
  const ch = store.createChannel({ name: 'HoloNet test' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt0361243', name: 'Star Wars: Clone Wars' });
  store.addSource(ch.id, { kind: 'series', ref: 'tt0458290', name: 'Star Wars: The Clone Wars' });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ streams: [
      { name: '[TB⚡] Comet 1080p', description: '📄 Star.Wars.The.Clone.Wars.S01E05.Rookies.1080p.WEB-DL.mkv', url: 'https://cdn.example/tcw.mkv',
        behaviorHints: { filename: 'Star.Wars.The.Clone.Wars.S01E05.Rookies.1080p.WEB-DL.mkv' } },
      { name: '[TB+] Torrentio\n1080p', title: 'Star.Wars.Clone.Wars.2003.1080p\nStar Wars Clone Wars (2003) 1080p - Episode 5.mkv', url: 'https://cdn.example/cw.mkv',
        behaviorHints: { filename: 'Star Wars Clone Wars (2003) 1080p - Episode 5.mkv' } },
    ] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  store.saveSettings({ streamAddons: [`http://127.0.0.1:${server.address().port}/manifest.json`] });
  try {
    const cw = await findStreams({ type: 'series', meta_id: 'tt0361243', video_id: 'tt0361243:1:5', title: 'Star Wars: Clone Wars' }, { id: 902, resolution: 1080, options: {} });
    assert.deepEqual(cw.map((c) => c.url), ['https://cdn.example/cw.mkv']);
    const tcw = await findStreams({ type: 'series', meta_id: 'tt0458290', video_id: 'tt0458290:1:5', title: 'Star Wars: The Clone Wars' }, { id: 902, resolution: 1080, options: {} });
    assert.deepEqual(tcw.map((c) => c.url), ['https://cdn.example/tcw.mkv']);
  } finally {
    server.close();
    store.saveSettings({ streamAddons: [] });
    store.deleteChannel(ch.id);
  }
});

test('rankStreams puts releases named after the title ahead of the rest, at any resolution', () => {
  const list = [
    s('[TB⚡] Comet 2160p', 'The.Middleman.S01E05.2160p.mkv'),
    s('[TB⚡] Comet 1080p', 'The.Middleman.S01E05.1080p.mkv'),
    s('[TB⚡] Comet 720p', 'The.Middle.S01E05.720p.mkv'),
  ];
  const own = { type: 'series', names: ['middle'], years: [2009, 2018] };
  const order = (streams, prefer = []) => rankStreams(streams, { resolution: 1080, options: {} }, prefer, [], own).map((r) => r.stream.title);
  assert.deepEqual(order(list), ['The.Middle.S01E05.720p.mkv', 'The.Middleman.S01E05.1080p.mkv', 'The.Middleman.S01E05.2160p.mkv']);
  assert.equal(order(list.slice(0, 2)).length, 2, 'the others stay as a fallback');
  assert.equal(order([...list, s('[TB⚡] Comet 480p', 'TM.Superfan.S01E05.480p.mkv')], ['Superfan'])[0], 'TM.Superfan.S01E05.480p.mkv', 'preferred words still win');
  assert.equal(rankStreams(list, { resolution: 1080, options: {} })[0].stream.title, 'The.Middleman.S01E05.1080p.mkv', 'no title given: as before');
});

test('"The Animated Series" after a show\'s name is the same show, unless the catalog has another by that name', async () => {
  const xmen = { id: 'tt0103584', type: 'series', names: ['x men'], years: [1992, 1997] };
  const list = [
    s('[TB+] Torrentio 480p', 'X-Men.[The.Animated.Series].S05E05.480p.mkv'),
    s('[TB+] Torrentio 1080p', 'X-Men.The.Animated.Series.S05E05.Longshot.1080p.UPSCALED.mkv'),
    s('[TB+] Torrentio 720p', 'X-Men TAS (1992) Season 1-5 720p'),
    s('[TB+] Torrentio 1080p', 'X-Men.Evolution.S01E05.1080p.mkv'),
  ];
  const asked = [];
  const catalog = (shows) => async (q, types) => { asked.push([q, types]); return shows; };
  const only = catalog([{ id: 'tt0103584', name: 'X-Men' }, { id: 'tt0112175', name: 'Spider-Man: The Animated Series' }]);
  const names = [...xmen.names, ...await animatedNames(xmen, list, only)];
  assert.deepEqual(asked, [['x men the animated series', ['series']]]);
  const order = (own) => rankStreams(list, { resolution: 1080, options: {} }, [], [], own).map((r) => `${r.resolution}${r.score[1] ? ' other' : ''}`);
  assert.deepEqual(order(xmen), ['480', '1080 other', '1080 other', '720 other']);
  assert.deepEqual(order({ ...xmen, names }), ['1080', '720', '480', '1080 other']);

  // Star Trek: The Animated Series is a show of its own; and without an answer we can't tell.
  const trek = { id: 'tt0060028', type: 'series', names: ['star trek'], years: [1966, 1969] };
  const tas = [s('[TB+] Torrentio 1080p', 'Star.Trek.The.Animated.Series.S01E01.1080p.mkv')];
  assert.deepEqual(await animatedNames(trek, tas, catalog([{ id: 'tt0069637', name: 'Star Trek: The Animated Series' }])), []);
  assert.deepEqual(await animatedNames(trek, tas, catalog([])), []);
  // Nothing to look up when no release says so, nor for a film.
  asked.length = 0;
  assert.deepEqual(await animatedNames(trek, [s('[TB+] Torrentio 1080p', 'Star.Trek.S01E01.1080p.mkv')], only), []);
  assert.deepEqual(await animatedNames({ ...xmen, type: 'movie' }, list, only), []);
  assert.equal(asked.length, 0);
});
