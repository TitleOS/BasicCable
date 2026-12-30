import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-air-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-air-hls-'));
const T = await import('../src/air/tracker.js');
const P = await import('../src/air/picture.js');
const M = await import('../src/air/maps.js');
const { countryOf, COUNTRY_CODES } = await import('../src/air/countries.js');
const { beamPicture, BEAM } = await import('../src/air/beam.js');
const { utilityConfig, utilityText, listUtilities, UTILITY_KINDS, AIR_CHOICES } = await import('../src/utilities.js');
const { pauseDownloads } = await import('../src/music.js');
const { MUSIC_SETS } = await import('../src/musicsets.js');
pauseDownloads(true);
const ffmpegHas = (...args) => { try { return execFileSync('ffmpeg', ['-hide_banner', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
const hasFfmpeg = !!ffmpegHas('-version');

// A made-up receiver: nowhere in particular.
const HOME = { lat: 40, lon: -100 };
const answer = (body, status = 200, type = 'application/json') => new Response(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });
const fakeNet = (routes, calls = []) => async (url) => {
  const u = String(url);
  calls.push(u);
  const hit = routes[u];
  if (hit === undefined) return answer({}, 404);
  return typeof hit === 'function' ? hit() : answer(hit);
};
const DEFAULTS = UTILITY_KINDS.aircraft.defaults;
const plane = (over = {}) => ({
  hex: 'aa0001', flight: 'TEST1', category: 'A3', ground: false, alt: 12300, gs: 250, track: 45, rate: 900, alarm: '', lat: 40.05, lon: -100.05, posAt: 0, trail: [],
  country: 'us', reg: 'N1AB', type: 'B738', long: 'BOEING 737-800', desc: 'L2J', military: false, ...over,
});
const draw = (look, planes, over = {}, extra = {}) => P.planesPicture(planes, { width: 1920, height: 1080, view: P.makeView(look, HOME, 50), cfg: { ...DEFAULTS, ...over }, at: 0, ...extra });

test('the tracker address is tidied, and a bare host is looked for in the usual places', () => {
  assert.equal(T.trackerBase('192.0.2.7:8080'), 'http://192.0.2.7:8080/');
  assert.equal(T.trackerBase('http://adsb.example/tar1090/data/aircraft.json'), 'http://adsb.example/tar1090/');
  assert.equal(T.trackerBase('https://adsb.example/tar1090/index.html?foo=1#map'), 'https://adsb.example/tar1090/');
  assert.throws(() => T.trackerBase(''), /address/);
  assert.throws(() => T.trackerBase('ftp://adsb.example'), /http/);
  assert.throws(() => T.trackerBase('http://me:secret@adsb.example'), /user name and password/);
  assert.deepEqual(T.trackerPlaces('192.0.2.7:8080'), ['http://192.0.2.7:8080/']);
  assert.deepEqual(T.trackerPlaces('http://192.0.2.7/radar/'), ['http://192.0.2.7/radar/']);
  assert.ok(T.trackerPlaces('192.0.2.7').includes('http://192.0.2.7:8080/'));
  assert.ok(T.trackerPlaces('192.0.2.7').includes('http://192.0.2.7/tar1090/'));
});

test('settings: the tracker is found from its IP address alone and the picture centred on its antenna', async () => {
  const at = 'http://192.0.2.7:8080/';
  const calls = [];
  const fetchImpl = fakeNet({ [`${at}data/aircraft.json`]: { aircraft: [] }, [`${at}data/receiver.json`]: { lat: 40.1234567, lon: -100.7654321, version: '3.16.22 wiedehopf' } }, calls);
  await assert.rejects(utilityConfig('aircraft', {}), /address of your tar1090/);
  await assert.rejects(utilityConfig('aircraft', { url: '192.0.2.9' }, null, { fetchImpl }), /usual ports/);
  const cfg = await utilityConfig('aircraft', { url: '192.0.2.7', look: 'radar', range: '100', sweep: false }, null, { fetchImpl });
  assert.equal(cfg.url, at);
  assert.deepEqual(cfg.center, { lat: 40.12346, lon: -100.76543 });
  assert.deepEqual([cfg.look, cfg.range, cfg.sweep, cfg.music, cfg.label], ['radar', 100, false, 'electronic', 'both']);
  // Saving again, with the address as typed or as found, doesn't need the tracker.
  const none = { fetchImpl: () => { throw new Error('asked again'); } };
  assert.equal((await utilityConfig('aircraft', { url: '192.0.2.7', range: 25 }, cfg, none)).range, 25);
  assert.equal((await utilityConfig('aircraft', { url: at, trails: 'off' }, cfg, none)).trails, 'off');
  // Coordinates of your own go before the tracker's; clearing them goes back.
  const moved = await utilityConfig('aircraft', { url: at, lat: '41.5', lon: ' -99 ' }, cfg, none);
  assert.deepEqual(moved.center, { lat: 41.5, lon: -99 });
  assert.deepEqual((await utilityConfig('aircraft', { url: at, lat: '', lon: '' }, moved, none)).center, cfg.center);
  for (const [body, why] of [[{ look: 'ww2' }, /look must be/], [{ range: 60 }, /range must be/], [{ lat: '41' }, /both/], [{ lat: 'x', lon: '1' }, /Latitude/], [{ lat: 40, lon: 200 }, /Longitude/], [{ minAlt: 9000, maxAlt: 2000 }, /under the highest/], [{ music: 'constructor' }, /music must be/]]) {
    await assert.rejects(utilityConfig('aircraft', body, cfg, none), why);
  }
  assert.deepEqual(utilityText(cfg), { title: 'Live Plane Radar', subtitle: 'Within 100 nautical miles', description: 'The planes and helicopters nearby, live from your own ADS-B receiver, with electronic music.' });
  assert.equal(listUtilities().find((u) => u.kind === 'aircraft').aircraft.choices.look.length, 3);
});

test('a tracker that keeps its location to itself: coordinates are asked for, and used', async () => {
  const at = 'http://adsb.example:8080/';
  for (const receiver of [{ version: '3' }, { lat: 0, lon: 0 }]) {
    const fetchImpl = fakeNet({ [`${at}data/aircraft.json`]: { aircraft: [] }, [`${at}data/receiver.json`]: receiver });
    await assert.rejects(utilityConfig('aircraft', { url: at, lat: '', lon: '' }, null, { fetchImpl }), /doesn't share its location. Enter your latitude and longitude/);
    assert.deepEqual((await utilityConfig('aircraft', { url: at, lat: '40', lon: '-100' }, null, { fetchImpl })).center, HOME);
  }
});

test('trails grow while a plane is listed and vanish with it; stale, position-less and ground-vehicle reports are left out', () => {
  const st = T.createTracker('http://adsb.example/');
  const t0 = 1_000_000_000;
  T.ingest(st, { now: t0 / 1000 - 400, aircraft: [
    { hex: 'AA0001', flight: 'TEST1   ', alt_baro: 5000, gs: 200, track: 10, lat: 40, lon: -100, seen_pos: 0.5, category: 'A3', squawk: '7700' },
    { hex: 'aa0002', alt_baro: 'ground', gs: 5, lat: 40.01, lon: -100.01, seen_pos: 1, r: 'N2', t: 'C172', dbFlags: 1 },
    { hex: 'aa0003', alt_baro: 9000 },
    { hex: 'aa0004', alt_baro: 9000, lat: 41, lon: -101, seen_pos: T.STALE_SECONDS + 5 },
    { hex: 'aa0005', lat: 40, lon: -100, category: 'C2' },
  ] }, t0);
  assert.deepEqual([...st.planes.keys()].sort(), ['aa0001', 'aa0002']);
  const a = st.planes.get('aa0001');
  assert.deepEqual([a.flight, a.posAt, a.country, a.alarm], ['TEST1', t0 - 500, 'us', 'EMERGENCY']);
  assert.equal(st.planes.get('aa0002').alt, 0);
  assert.deepEqual(T.identify(st, st.planes.get('aa0002')), { reg: 'N2', type: 'C172', long: '', desc: '', military: true });
  // tar1090's history (its clock is 400 s behind ours) goes in front, once, without what we saw ourselves.
  const was = (s) => t0 / 1000 - 400 - s;
  T.seedTrails(st, [
    { now: was(20), aircraft: [['aa0001', 4800, 200, 10, 39.98, -100], ['bb0001', 0, 0, 0, 1, 1]] }, { now: was(40), aircraft: [['aa0001', 4600, 200, 10, 39.96, -100]] },
    { now: was(10), aircraft: [{ hex: 'aa0001', lat: 39.99, lon: -100 }] }, { now: was(600), aircraft: [['aa0001', 100, 90, 10, 39, -100]] }, { now: was(0), aircraft: [['aa0001', 5000, 200, 10, 40, -100]] },
  ], t0);
  assert.deepEqual(st.planes.get('aa0001').trail.map((q) => q[0]), [39.96, 39.98, 39.99, 40], 'in order, and only this flight: what came before a long gap is left out');
  // The same position again adds no point; a new one does.
  T.ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5100, lat: 40, lon: -100, seen_pos: 1.5 }] }, t0 + 1000);
  T.ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5200, lat: 40.01, lon: -100, seen_pos: 0 }] }, t0 + 2000);
  assert.deepEqual([...st.planes.keys()], ['aa0001'], 'a plane no longer listed is gone');
  assert.equal(st.planes.get('aa0001').trail.length, 5);
  T.ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5300, lat: 40.02, lon: -100, seen_pos: T.STALE_SECONDS + 1 }] }, t0 + 70000);
  assert.equal(st.planes.size, 0);
});

test('models and registrations come from the tracker\'s own database, looked up once', async () => {
  const at = 'http://adsb.example/tar1090/';
  const calls = [];
  const fetchImpl = fakeNet({
    [at]: () => answer('<script>let databaseFolder = "db-3.14";</script>', 200, 'text/html'),
    [`${at}db-3.14/icao_aircraft_types2.js`]: { B738: ['BOEING 737-800', 'L2J', 'M'], H60: ['SIKORSKY UH-60 Black Hawk', 'H2T', 'M'] },
    [`${at}db-3.14/A.js`]: { 'BCDEF': ['N1AB', 'B738', '00', ''], children: ['AE'] },
    [`${at}db-3.14/AE.js`]: () => answer(zlib.gzipSync(JSON.stringify({ 1234: ['88-26001', 'H60', '10', ''] }))),
  }, calls);
  const reg = T.createRegistry(at, { fetchImpl });
  assert.equal(reg.get('abcdef'), null, 'not known yet: asked for in the background');
  reg.get('ae1234'); reg.get('a00000'); reg.get('~12345');
  await reg.settled();
  assert.deepEqual(reg.get('abcdef'), { reg: 'N1AB', type: 'B738', long: 'BOEING 737-800', desc: 'L2J', military: false });
  assert.deepEqual(reg.get('ae1234'), { reg: '88-26001', type: 'H60', long: 'SIKORSKY UH-60 Black Hawk', desc: 'H2T', military: true });
  assert.equal(reg.get('a00000'), null);
  assert.equal(calls.length, 4, 'each file once');
  // A page without a database, or one pointing elsewhere, isn't followed.
  const odd = [];
  const bad = T.createRegistry(at, { fetchImpl: fakeNet({ [at]: () => answer('databaseFolder = "../../etc"', 200, 'text/html') }, odd) });
  bad.get('abcdef'); await bad.settled(); bad.get('abcdef'); await bad.settled();
  assert.deepEqual(odd, [at]);
});

test('polling: paths start with tar1090\'s history, and an outage is reported and recovered from', async () => {
  const at = 'http://adsb.example/';
  const now = () => Date.now() / 1000;
  let up = true;
  const fetchImpl = fakeNet({
    [`${at}data/aircraft.json`]: () => (up ? answer({ now: now(), aircraft: [{ hex: 'aa0001', lat: 40, lon: -100, seen_pos: 0 }] }) : answer({}, 502)),
    [`${at}chunks/chunks.json`]: { chunks: ['chunk_1.gz', '../secret', 'current_large.gz'] },
    [`${at}chunks/chunk_1.gz`]: () => answer(zlib.gzipSync(JSON.stringify({ files: [{ now: now() - 60, aircraft: [['aa0001', 1, 1, 1, 39.9, -100]] }] }))),
  });
  const st = T.createTracker(at, { fetchImpl });
  await T.refreshTracker(st, { fetchImpl });
  await st.history;
  assert.deepEqual(st.planes.get('aa0001').trail.map((q) => q[0]), [39.9, 40]);
  up = false;
  for (let i = 0; i < 3; i++) await T.refreshTracker(st, { fetchImpl, interval: 0 });
  assert.equal(st.error, 'HTTP 502');
  assert.equal(st.planes.size, 1, 'the planes stay until their positions are old');
  up = true;
  await T.refreshTracker(st, { fetchImpl, interval: 0 });
  assert.equal(st.error, '');
});

test('a plane is carried forward along its track at its ground speed, for at most 20 seconds', () => {
  const p = { lat: 40, lon: -100, gs: 360, track: 90, posAt: 0, ground: false };
  const metres = (T.positionAt(p, 10000).lon + 100) * 111320 * Math.cos((40 * Math.PI) / 180);
  assert.ok(Math.abs(metres - 360 * 0.514444 * 10) < 1, `${metres}`);
  assert.deepEqual(T.positionAt(p, 60000), T.positionAt(p, 20000));
  for (const still of [{ ground: true }, { track: null }]) assert.deepEqual(T.positionAt({ ...p, ...still }, 10000), { lat: 40, lon: -100 });
  assert.deepEqual(T.positionAt(p, -5000), { lat: 40, lon: -100 });
});

test('an address says its country, and every country has its flag', () => {
  for (const [hex, code] of [['a1b2c3', 'us'], ['C01234', 'ca'], ['4d0123', 'lu'], ['3c6444', 'de'], ['406abc', 'gb'], ['780123', 'cn'], ['789123', 'hk'], ['0d0001', 'mx']]) assert.equal(countryOf(hex), code, hex);
  for (const hex of ['~a1b2c3', '', 'zzz', '000000', 'ffffff', null]) assert.equal(countryOf(hex), null);
  for (const c of COUNTRY_CODES) assert.ok(fs.existsSync(new URL(`../src/air/flags/${c}.png`, import.meta.url)), c);
});

test('both views put home in the middle, north up, with the range reaching the same height', () => {
  for (const look of ['satellite', 'radar']) {
    const v = P.makeView(look, HOME, 50);
    const at = v.project(HOME.lat, HOME.lon);
    assert.ok(Math.abs(at.x - v.cx) < 1e-6 && Math.abs(at.y - v.cy) < 1e-6);
    const north = v.project(HOME.lat + 50 / 60, HOME.lon);
    assert.ok(Math.abs(v.cy - north.y - 471) < 6, `${look}: ${v.cy - north.y}`);
    assert.ok(v.project(HOME.lat, HOME.lon + 0.5).x > v.cx + 100);
  }
  const { nm, brg } = P.rangeAndBearing(HOME, { lat: 40, lon: -99 });
  assert.ok(Math.abs(nm - 46) < 0.2 && Math.abs(brg - 90) < 1);
  // Across the date line.
  const v = P.makeView('street', { lat: 0, lon: 179.9 }, 50);
  assert.ok(Math.abs(v.project(0, -179.9).x - v.cx) < 200);
});

test('map tiles cover the picture; the US comes from USGS, and blank pieces past the border from Esri', async (t) => {
  const view = P.tileView(P.makeView('satellite', HOME, 50));
  const { zoom, tiles } = M.layTiles(view);
  assert.ok(zoom >= 9 && zoom <= 10);
  assert.ok(Math.min(...tiles.map((q) => q.left)) <= 0 && Math.max(...tiles.map((q) => q.left + q.size)) >= 1920);
  assert.ok(Math.min(...tiles.map((q) => q.top)) <= 0 && Math.max(...tiles.map((q) => q.top + q.size)) >= 1080);
  assert.match(M.mapCredit('satellite', HOME), /USGS/);
  assert.match(M.mapCredit('street', { lat: 48.8, lon: 2.3 }), /Esri/);
  if (!/\bsvg\b/.test(ffmpegHas('-decoders'))) return t.skip('this ffmpeg can\'t draw SVG');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-map-'));
  const pic = (color, size) => { const f = path.join(dir, `${color}.png`); execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=${color}:s=256x256`, '-frames:v', '1', f]); return Buffer.concat([fs.readFileSync(f), Buffer.alloc(size)]); };
  const [green, blank] = [pic('green', 5000), pic('white', 0)];
  const calls = [];
  const fetchImpl = async (u) => { calls.push(u); return answer(/nationalmap/.test(u) && calls.length % 2 ? blank : green, 200, 'image/png'); };
  const file = await M.stitchedMap('satellite', view, { dir, fetchImpl });
  assert.ok(calls.some((u) => /arcgisonline/.test(u)));
  const [r, g] = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], {});
  assert.ok(g > 60 && r < 40, 'no blank pieces left');
  const before = calls.length;
  assert.equal(await M.stitchedMap('satellite', view, { dir, fetchImpl }), file);
  assert.equal(calls.length, before, 'kept');
});

test('short model names keep what people call the plane', () => {
  for (const [long, type, name] of [['BOEING 737-800', 'B738', '737-800'], ['BELL 407', 'B407', 'Bell 407'], ['CESSNA 172 Skyhawk', 'C172', '172 Skyhawk'], ['EMBRAER ERJ-170-200 (long wing)', 'E75L', 'ERJ-170-200'], ['SIKORSKY UH-60 Black Hawk', 'H60', 'UH-60'], ['BOEING 787-8 Dreamliner', 'B788', '787-8'], ['CESSNA 421 Executive Commuter', 'C421', 'Cessna 421'], ['GULFSTREAM AEROSPACE Gulfstream', 'GLF4', 'GLF4'], ['', 'GLF5', 'GLF5'], ['', '', '']]) assert.equal(P.modelName({ long, type }), name);
});

test('each plane gets its icon and label; the bar counts airplanes and helicopters separately', () => {
  const heli = plane({ hex: 'aa0002', flight: 'MED1', reg: 'N911XX', category: 'A7', long: 'BELL 407', type: 'B407', desc: 'H1T', lat: 39.9, alt: 800, rate: -500, gs: 90 });
  const typed = plane({ hex: 'aa0003', reg: 'N3', category: '', desc: 'H2T', lat: 39.8 });
  const far = plane({ hex: 'aa0004', reg: 'NFAR', lat: 45 });
  const ground = plane({ hex: 'aa0005', reg: 'NGND', ground: true, alt: 0, lat: 39.95 });
  for (const look of ['satellite', 'radar']) {
    const { svg, airplanes, helicopters } = draw(look, [plane({ reg: 'N<1&' }), heli, typed, far, ground]);
    assert.deepEqual([airplanes, helicopters], [1, 2]);
    assert.match(svg, /N&lt;1&amp;/);
    assert.match(svg, />1<\/text><text[^>]*>airplane<\/text>/);
    assert.match(svg, />2<\/text><text[^>]*>helicopters<\/text>/);
    assert.match(svg, /737-800/);
    assert.match(svg, /id="flag-us"/);
    assert.doesNotMatch(svg, /NFAR|NGND/);
    assert.equal(draw(look, [ground], { hideGround: false }).airplanes, 1);
  }
  assert.match(draw('satellite', [plane()], { spotlight: false }).svg, /12,300 ft <tspan[^>]*>↑<\/tspan></);
  assert.match(draw('radar', [plane()], { spotlight: false }).svg, />123↑ 250</);
  // The registration sits under the model or flag.
  const y = (svg, s) => Number(svg.match(new RegExp(`y="([\\d.]+)"[^>]*>${s}<`))[1]);
  const map = draw('satellite', [plane()], { spotlight: false }).svg;
  assert.ok(y(map, 'N1AB') > y(map, '737-800'));
});

test('labels, details, trails, colours and altitude limits follow the settings', () => {
  const p = plane({ trail: [[39.7, -100.4, -20 * 60e3], [39.9, -100.2, -60e3], [40, -100.1, -30e3]] });
  const off = { spotlight: false };
  assert.doesNotMatch(draw('street', [p], { ...off, label: 'model' }).svg, /flag-us/);
  const flagOnly = draw('street', [p], { ...off, label: 'flag' }).svg;
  assert.match(flagOnly, /flag-us/); assert.doesNotMatch(flagOnly, /737-800/);
  assert.doesNotMatch(draw('street', [p], { ...off, detail: 'none' }).svg, /12,300/);
  assert.match(draw('street', [p], { ...off, detail: 'full' }).svg, /TEST1[\s\S]*12,300 ft.* · 250 kt/);
  const line = (trails) => draw('street', [p], { ...off, trails }).svg.match(/<polyline points="([^"]+)"/)?.[1].split(' ').length;
  assert.deepEqual([line('full'), line('short'), line('off')], [4, 3, undefined]);
  assert.match(draw('street', [p], off).svg, /hsl\(\d+, 88%, 58%\)/);
  assert.doesNotMatch(draw('street', [p], { ...off, altitudeColors: false }).svg, /hsl/);
  assert.equal(draw('street', [p], { minAlt: 15000 }).airplanes, 0);
  assert.equal(draw('street', [p], { maxAlt: 10000 }).airplanes, 0);
  assert.equal(draw('street', [p], { minAlt: 10000, maxAlt: 15000 }).airplanes, 1);
  assert.match(draw('radar', [plane({ military: true })], off).svg, /MIL 737-800/);
  assert.doesNotMatch(draw('radar', [plane({ military: true })], { ...off, military: false }).svg, /MIL/);
  assert.match(draw('radar', [plane({ alarm: 'EMERGENCY' })], off).svg, /EMERGENCY/);
  // A plane nothing is known about still gets a name; one with nothing reported still gets drawn.
  assert.match(draw('radar', [plane({ hex: '~aa0009', flight: '', reg: '', type: '', long: '', country: null, alt: null, gs: null, track: null, rate: null })]).svg, /~AA0009/);
});

test('an empty sky and a silent tracker each say so', () => {
  assert.match(draw('radar', []).svg, /Quiet skies/);
  assert.match(draw('satellite', [], {}, { error: 'timeout' }).svg, /isn&apos;t answering/);
  assert.doesNotMatch(draw('satellite', [plane()], {}, { error: 'timeout' }).svg, /answering/);
});

test('labels keep their side from one second to the next and keep clear of other planes', () => {
  const box = { x: 0, y: 0, w: 1000, h: 1000 };
  const item = (id, x, y) => ({ id, x, y, w: 100, h: 60, gap: 22 });
  const slots = new Map();
  const [a, b] = P.placeLabels([item('a', 500, 500), item('b', 500, 555)], box, { slots });
  const hit = (p, q) => p.box.x < q.box.x + q.box.w && q.box.x < p.box.x + p.box.w && p.box.y < q.box.y + q.box.h && q.box.y < p.box.y + p.box.h;
  assert.ok(!hit(a, b));
  const side = slots.get('a');
  assert.notEqual(side, 0, 'below would cover the other plane');
  // The other plane moves just clear of the first choice: not worth a jump. Once it's gone, the label settles.
  P.placeLabels([item('a', 500, 500), item('b', 500, 606)], box, { slots });
  assert.equal(slots.get('a'), side);
  P.placeLabels([item('a', 500, 500)], box, { slots });
  assert.deepEqual([...slots.keys()], ['a']);
  const edge = P.placeLabels([item('c', 500, 990)], box)[0].box;
  assert.ok(edge.y + edge.h <= 1000, 'stays on the picture');
});

test('the details card gives each plane a turn, and an emergency goes first', () => {
  const scene = P.createScene();
  const list = [{ hex: 'a', reg: 'A', nm: 1 }, { hex: 'b', reg: 'B', nm: 2 }, { hex: 'c', reg: 'C', nm: 3, ground: true }];
  const t0 = 1e9;
  const at = (s, l = list) => P.pickSpotlight(scene, l, t0 + s * 1000)?.hex;
  assert.deepEqual([at(0), at(10), at(16), at(25), at(32)], ['a', 'a', 'b', 'b', 'a']);
  assert.equal(at(33, [...list, { hex: 'd', reg: 'D', nm: 40, alarm: 'EMERGENCY' }]), 'd');
  assert.equal(at(34), 'b', 'the plane left: someone else\'s turn');
  assert.equal(P.pickSpotlight(scene, [], t0 + 40000), null);
});

test('the beam points where it should and fades behind', () => {
  const o = { w: 101, h: 101, strength: 0.24, tail: 60 };
  const pic = beamPicture(90, o, undefined);
  const v = (x, y) => pic[y * 101 + x];
  assert.ok(v(95, 49) > 50, 'just behind the beam');
  assert.ok(v(80, 20) > 0 && v(80, 20) < v(95, 49), 'fainter further behind');
  assert.equal(v(50, 95), 0);
  assert.equal(v(5, 50), 0);
  assert.equal((BEAM.fps * BEAM.seconds) % 1, 0);
});

test('the radar\'s still parts: rings to the range, nearby airports, the song', () => {
  const view = P.makeView('radar', { lat: 44.9, lon: -93.2 }, 50);
  const svg = P.radarStill({ width: 1920, height: 1080, view, nowPlaying: 'Old Key & more' });
  assert.match(svg, />50<\/text>/);
  assert.match(svg, />MSP<\/text>/);
  assert.match(svg, /Old Key &amp; more/);
  assert.ok(view.keep.length >= 1);
  assert.ok(P.airportsNear({ lat: 51.47, lon: -0.45 }, 5).some((a) => a.code === 'LHR' && a.runways.length === 2));
  const map = (over) => P.mapStill({ width: 1280, height: 720, view: P.makeView('street', HOME, 25), credit: 'Map: USGS', ...over });
  assert.match(map(), /5 nm|10 nm/); assert.match(map(), /Map: USGS/);
  assert.match(map(), /<circle/); assert.doesNotMatch(map({ hideHome: true }), /<circle/);
});

test('the music on offer exists, and "no music" is a choice', () => {
  for (const key of Object.keys(AIR_CHOICES.music)) assert.ok(key === 'none' || MUSIC_SETS[key], key);
  assert.ok(MUSIC_SETS.electronic.tracks.length >= 20);
  for (const t of MUSIC_SETS.electronic.tracks) { assert.equal(t.licence, 'CC0'); assert.match(t.url, /^https:\/\/upload\.wikimedia\.org\/[^?]+\.ogg$/); }
});

test('the playout lays live pictures over the still one, on top of the beam, ahead of time but not by much', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const { beamLoop } = await import('../src/air/beam.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-live-'));
  const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  const png = path.join(dir, 'base.bmp');
  ff('-f', 'lavfi', '-i', 'color=black:s=320x180', '-frames:v', '1', '-pix_fmt', 'bgr24', png);
  // White at the right once drawn for 8 s in; see-through everywhere else but a corner (ffmpeg takes a BMP
  // that is see-through all over for a solid one).
  const live = (on) => ff('-f', 'lavfi', '-i', 'color=white:s=320x180,format=bgra', '-vf', `geq=r=255:g=255:b=255:a='if(gt(X,240)*${on}+lt(X+Y,2),255,0)'`, '-frames:v', '1', '-pix_fmt', 'bgra', '-f', 'image2pipe', '-c:v', 'bmp', '-');
  const [off, on] = [live(0), live(1)];
  const r = Object.create(ChannelRunner.prototype);
  const t0 = Date.now();
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0, contentTotal: 0, maxTarget: 6, visible: 0, timeBase: t0, anchored: true, waiters: [], stopped: false, capsBurst: true });
  r.pruneFiles = () => {};
  const asked = [];
  const overlay = { fps: 1, draw: async (at) => { asked.push([at, Date.now()]); return at >= t0 + 8000 ? on : off; } };
  const frame = { png, width: 320, height: 180, clockBox: null, overlay, beam: { ...BEAM, file: await beamLoop(path.join(dir, 'b')), width: 252, height: 166 } };
  const out = await r.runFfmpeg(r.utilityArgs(frame, null, 14, 30), { feed: (stdin, info) => r.feedOverlay(stdin, overlay, info) });
  assert.equal(out.code, 0);
  assert.ok(Math.abs(out.seconds - 14) < 0.5, `${out.seconds}s`);
  assert.ok(asked.every(([at, now]) => at - now <= 12500), 'never drawn long before it is due');
  const all = path.join(dir, 'all.ts');
  fs.writeFileSync(all, Buffer.concat(r.segments.map((s) => fs.readFileSync(path.join(dir, s.name)))));
  const raw = ff('-i', all, '-vf', 'format=gray', '-f', 'rawvideo', '-');
  const at = (sec, x, y) => raw[Math.round(sec * 25) * 320 * 180 + y * 320 + x];
  assert.ok(at(1, 300, 90) < 40 && at(13, 300, 90) > 200, 'the live picture appears when due');
  // The beam turns once in 12 s: at 3.3 s it has just passed the right of its centre (126, 83), at 9.3 s the left.
  assert.ok(at(3.3, 200, 78) > at(9.3, 200, 78) + 15, 'the beam is on the right');
  assert.ok(at(9.3, 40, 86) > at(3.3, 40, 86) + 15, 'then on the left');
});
