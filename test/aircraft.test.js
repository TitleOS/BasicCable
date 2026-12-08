import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-air-'));
const {
  trackerBase, checkTracker, createTracker, ingest, positionAt, worldPx, makeView, mapMiles,
  aircraftOverlay, aircraftChrome, altitudeColor, planeDetail, STALE_SECONDS,
} = await import('../src/aircraft.js');
const { utilityConfig, utilityText, listUtilities } = await import('../src/utilities.js');

// A made-up receiver: nowhere in particular.
const CENTER = { lat: 40, lon: -100 };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, headers: new Headers({ 'content-type': 'application/json' }) });
const fakeTracker = (routes) => async (url) => {
  const u = String(url);
  for (const [suffix, body] of Object.entries(routes)) if (u.endsWith(suffix)) return typeof body === 'function' ? body() : json(body);
  return json({}, 404);
};

test('the tracker address is tidied: scheme added, data links and pages trimmed to the base', () => {
  assert.equal(trackerBase('192.0.2.7:8080'), 'http://192.0.2.7:8080/');
  assert.equal(trackerBase('http://adsb.example/tar1090/data/aircraft.json'), 'http://adsb.example/tar1090/');
  assert.equal(trackerBase('https://adsb.example/tar1090/index.html?foo=1#map'), 'https://adsb.example/tar1090/');
  assert.equal(trackerBase(' http://adsb.example '), 'http://adsb.example/');
  assert.throws(() => trackerBase(''), /address/);
  assert.throws(() => trackerBase('ftp://adsb.example'), /http/);
  assert.throws(() => trackerBase('http://me:secret@adsb.example'), /user name and password/);
});

test('checking a tracker finds the antenna, and says what is wrong when it can\'t', async () => {
  const good = fakeTracker({ 'data/receiver.json': { lat: 40.123456, lon: -100.654321, version: '3.16 wiedehopf' }, 'data/aircraft.json': { now: 1, aircraft: [{ hex: 'abc123' }] } });
  const found = await checkTracker('http://adsb.example/', { fetchImpl: good });
  assert.deepEqual(found, { center: { lat: 40.12346, lon: -100.65432 }, version: '3.16', aircraft: 1 });
  await assert.rejects(checkTracker('http://adsb.example/', { fetchImpl: fakeTracker({}) }), /didn't answer/);
  await assert.rejects(checkTracker('http://adsb.example/', { fetchImpl: fakeTracker({ 'data/receiver.json': { version: 'x' } }) }), /antenna/);
  await assert.rejects(checkTracker('http://adsb.example/', { fetchImpl: fakeTracker({ 'data/receiver.json': { lat: 1, lon: 2 }, 'data/aircraft.json': { nope: 1 } }) }), /aircraft list/);
});

test('air traffic settings: the tracker is checked on save and the map centred on its antenna', async () => {
  const fetchImpl = fakeTracker({ 'data/receiver.json': { lat: 40, lon: -100, version: '3.16' }, 'data/aircraft.json': { aircraft: [] } });
  await assert.rejects(utilityConfig('aircraft', {}), /tracker's address/);
  await assert.rejects(utilityConfig('aircraft', { url: 'adsb.example', zoom: 9 }, null, { fetchImpl }), /zoom 10 to 14/);
  await assert.rejects(utilityConfig('aircraft', { url: 'adsb.example', imagery: 'bing' }, null, { fetchImpl }), /google or esri/);
  const cfg = await utilityConfig('aircraft', { url: 'adsb.example:8080', zoom: '13', imagery: 'esri' }, null, { fetchImpl });
  assert.equal(cfg.url, 'http://adsb.example:8080/');
  assert.deepEqual(cfg.center, CENTER);
  assert.equal(cfg.zoom, 13);
  assert.equal(cfg.imagery, 'esri');
  assert.equal(cfg.music, 'classical');
  // Saving again with the same address doesn't ask the tracker again.
  const again = await utilityConfig('aircraft', { url: 'http://adsb.example:8080', zoom: 12 }, cfg, { fetchImpl: () => { throw new Error('asked again'); } });
  assert.equal(again.zoom, 12);
  assert.deepEqual(again.center, CENTER);
  assert.equal(utilityText(again).title, 'Live Air Traffic');
  const listed = listUtilities().find((u) => u.kind === 'aircraft');
  assert.deepEqual(listed.aircraft.zooms.map((z) => z.zoom), [10, 11, 12, 13, 14]);
  assert.ok(listed.aircraft.zooms[0].miles > listed.aircraft.zooms[4].miles);
});

test('Web Mercator: the view puts its centre mid-frame, north up, east right, and scales with the frame', () => {
  const v = makeView(CENTER, 12, 1920, 1080);
  assert.deepEqual(v.project(CENTER.lat, CENTER.lon), { x: 960, y: 540 });
  const ne = v.project(CENTER.lat + 0.05, CENTER.lon + 0.05);
  assert.ok(ne.x > 960 && ne.y < 540);
  // One tile at zoom 12 is 256 pixels at 1080 lines, 170.7 at 720.
  const a = worldPx(CENTER.lat, CENTER.lon, 12);
  const small = makeView(CENTER, 12, 1280, 720);
  const p = small.project(CENTER.lat, CENTER.lon + (360 / 2 ** 12));
  assert.ok(Math.abs(p.x - 640 - (256 * 720) / 1080) < 0.01, `${p.x}`);
  assert.ok(a.x > 0 && a.y > 0);
  assert.equal(Math.round(mapMiles(45, 12)), 32);
  assert.equal(Math.round(mapMiles(45, 10)), 129);
});

test('a plane is carried forward along its track at its ground speed, for at most 20 seconds', () => {
  const p = { lat: 40, lon: -100, gs: 360, track: 90, posAt: 0, ground: false }; // 360 kt east
  const after10 = positionAt(p, 10000);
  assert.equal(after10.lat, 40);
  const metres = (after10.lon + 100) * 111320 * Math.cos((40 * Math.PI) / 180);
  assert.ok(Math.abs(metres - 360 * 0.514444 * 10) < 1, `${metres}`);
  assert.deepEqual(positionAt(p, 60000), positionAt(p, 20000));
  const north = positionAt({ ...p, track: 0 }, 10000);
  assert.ok(north.lat > 40 && Math.abs(north.lon + 100) < 1e-12);
  assert.deepEqual(positionAt({ ...p, ground: true }, 10000), { lat: 40, lon: -100 });
  assert.deepEqual(positionAt({ ...p, track: null }, 10000), { lat: 40, lon: -100 });
  assert.deepEqual(positionAt(p, -5000), { lat: 40, lon: -100 }); // never backwards
});

test('trails grow while a plane is listed and vanish with it; stale and position-less reports are left out', () => {
  const st = createTracker('http://adsb.example/');
  const t0 = 1_000_000;
  ingest(st, { aircraft: [
    { hex: 'AA0001', flight: 'TEST1   ', alt_baro: 5000, gs: 200, track: 10, lat: 40, lon: -100, seen_pos: 0.5, category: 'A3' },
    { hex: 'aa0002', alt_baro: 'ground', gs: 5, lat: 40.01, lon: -100.01, seen_pos: 1 },
    { hex: 'aa0003', alt_baro: 9000 }, // no position
    { hex: 'aa0004', alt_baro: 9000, lat: 41, lon: -101, seen_pos: STALE_SECONDS + 5 }, // stale
  ] }, t0);
  assert.deepEqual([...st.planes.keys()].sort(), ['aa0001', 'aa0002']);
  const a = st.planes.get('aa0001');
  assert.equal(a.flight, 'TEST1');
  assert.equal(a.posAt, t0 - 500);
  assert.equal(st.planes.get('aa0002').ground, true);
  assert.equal(st.planes.get('aa0002').alt, 0);
  // The same position again adds no point; a new one does.
  ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5100, lat: 40, lon: -100, seen_pos: 1.5 }, { hex: 'aa0002', alt_baro: 'ground', lat: 40.01, lon: -100.01, seen_pos: 2 }] }, t0 + 1000);
  ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5200, lat: 40.01, lon: -100, seen_pos: 0 }, { hex: 'aa0002', alt_baro: 'ground', lat: 40.01, lon: -100.01, seen_pos: 3 }] }, t0 + 2000);
  assert.equal(st.planes.get('aa0001').trail.length, 2);
  assert.equal(st.planes.get('aa0001').alt, 5200);
  // aa0002 leaves the list: it and its path are gone.
  ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5300, lat: 40.02, lon: -100, seen_pos: 0 }] }, t0 + 3000);
  assert.deepEqual([...st.planes.keys()], ['aa0001']);
  assert.equal(st.planes.get('aa0001').trail.length, 3);
  // Its position goes stale while it's still listed: gone too.
  ingest(st, { aircraft: [{ hex: 'aa0001', alt_baro: 5300, lat: 40.02, lon: -100, seen_pos: STALE_SECONDS + 1 }] }, t0 + 70000);
  assert.equal(st.planes.size, 0);
});

test('the overlay draws each plane with its path and label, counts what is in view, and escapes text', () => {
  const view = makeView(CENTER, 12, 1920, 1080);
  const planes = [
    { hex: 'aa0001', flight: 'A<B&C', alt: 12300, rate: 900, gs: 250, track: 45, lat: 40.01, lon: -100.01, posAt: 0, category: 'A3', trail: [[40, -100.02], [40.005, -100.015], [40.01, -100.01]] },
    { hex: 'aa0002', flight: '', alt: 800, rate: -500, gs: 90, track: 180, lat: 40, lon: -99.99, posAt: 0, category: 'A7', trail: [[40, -99.99]] },
    { hex: 'aa0003', flight: 'FAR1', alt: 30000, gs: 450, track: 270, lat: 45, lon: -100, posAt: 0, category: 'A3', trail: [[45, -100]] }, // far off the map
  ];
  const { svg, shown } = aircraftOverlay(planes, { width: 1920, height: 1080, view, at: 0 });
  assert.equal(shown, 2);
  assert.match(svg, /A&lt;B&amp;C/);
  assert.match(svg, /AA0002/); // no callsign: the ICAO address
  assert.match(svg, /12,300 ft <tspan[^>]*>↑<\/tspan> · 250 kt/); // the arrow in a font that has it
  assert.match(svg, /800 ft <tspan[^>]*>↓<\/tspan> · 90 kt/);
  assert.match(svg, /1 aircraft · 1 helicopter in view/);
  assert.equal((svg.match(/<polyline/g) || []).length, 3); // every path is drawn (off the frame, it's clipped)
  assert.doesNotMatch(svg, /FAR1/);
  assert.match(aircraftOverlay([], { width: 1920, height: 1080, view }).svg, /Quiet skies/);
  assert.match(aircraftOverlay([], { width: 1920, height: 1080, view, error: 'timeout' }).svg, /isn&apos;t answering: map only/);
  const chrome = aircraftChrome({ width: 1920, height: 1080, view, nowPlaying: 'Haydn & sons', credit: 'Imagery ©Google' });
  assert.match(chrome, /LIVE AIR TRAFFIC/);
  assert.match(chrome, /Haydn &amp; sons/);
  assert.match(chrome, /\d+ miles?|mi</);
});

test('altitude colours and labels follow tar1090', () => {
  assert.equal(altitudeColor({ ground: true }), 'hsl(0, 0%, 70%)');
  assert.equal(altitudeColor({ alt: 1000 }), 'hsl(20, 85%, 55%)');
  assert.equal(altitudeColor({ alt: 10000 }), 'hsl(140, 85%, 55%)');
  assert.equal(altitudeColor({ alt: 60000 }), 'hsl(300, 85%, 55%)');
  assert.equal(planeDetail({ ground: true, gs: 12 }), 'on the ground · 12 kt');
  assert.equal(planeDetail({ alt: 3500, rate: 0, gs: null }), '3,500 ft');
});
