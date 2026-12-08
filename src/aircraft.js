// The air traffic channel: planes and helicopters from the user's own ADS-B receiver (tar1090 / readsb, which
// serve data/aircraft.json), drawn live with their paths over a satellite map of the area around the antenna.
//
// The map and the channel's frame are drawn once per song. The planes are drawn once a second into a
// transparent picture that the playout pipes into the running ffmpeg, each one for the moment it will be on
// screen: positions are carried forward from the last report along the plane's track at its ground speed.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config, log, VERSION } from './config.js';

const UA = { 'user-agent': `BasicCable/${VERSION}` };
const FONT = "Montserrat, 'DejaVu Sans', Arial, sans-serif";
const TILE = 256;
const BASE_W = 1920;
const BASE_H = 1080;
const EARTH = 156543.03392; // metres per pixel at zoom 0 on the equator
export const ZOOMS = [10, 11, 12, 13, 14];
export const STALE_SECONDS = 60; // a position this old is a plane the receiver has lost
const MAX_EXTRAPOLATE_SECONDS = 20;
const MAX_TRAIL = 3600; // points (an hour at one a second)

export const IMAGERY = {
  google: {
    name: 'Google satellite',
    credit: 'Imagery ©Google',
    url: (x, y, z) => `https://mt${(x + y) % 4}.google.com/vt/lyrs=s&x=${x}&y=${y}&z=${z}`,
  },
  esri: {
    name: 'Esri World Imagery',
    credit: 'Imagery: Esri, Maxar, Earthstar Geographics',
    url: (x, y, z) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
  },
};

const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
const r1 = (n) => Math.round(n * 10) / 10;

async function getJson(url, fetchImpl, timeoutMs) {
  const res = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// the tracker

/**
 * The tracker's base address from what the user typed: "10.0.0.5:8080", "http://host/tar1090/" or a link to
 * its data/aircraft.json all come out as "http://host:port/path/".
 */
export function trackerBase(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter your ADS-B tracker\'s address');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new Error('That is not a web address'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('The address must start with http:// or https://');
  if (u.username || u.password) throw new Error('Leave the user name and password out of the address');
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/\/data\/(aircraft|receiver)\.json$/i, '/').replace(/\/index\.html?$/i, '/').replace(/\/*$/, '/');
  return u.toString();
}

/**
 * Check the tracker answers and where its antenna is (the map is centred there). Resolves to
 * { center: { lat, lon }, version, aircraft } or throws with a message for the user.
 */
export async function checkTracker(base, { fetchImpl = fetch } = {}) {
  let receiver;
  try {
    receiver = await getJson(new URL('data/receiver.json', base), fetchImpl, 8000);
  } catch (e) {
    throw new Error(`The tracker didn't answer at that address (${e.message})`);
  }
  if (!Number.isFinite(receiver?.lat) || !Number.isFinite(receiver?.lon)) {
    throw new Error('The tracker doesn\'t say where its antenna is: set the receiver\'s location in readsb or tar1090');
  }
  let list;
  try {
    list = await getJson(new URL('data/aircraft.json', base), fetchImpl, 8000);
  } catch (e) {
    throw new Error(`The tracker answered, but not with its aircraft list (${e.message})`);
  }
  if (!Array.isArray(list?.aircraft)) throw new Error('The tracker answered, but not with its aircraft list (data/aircraft.json)');
  return {
    center: { lat: Math.round(receiver.lat * 1e5) / 1e5, lon: Math.round(receiver.lon * 1e5) / 1e5 },
    version: String(receiver.version || '').split(' ')[0],
    aircraft: list.aircraft.length,
  };
}

export const createTracker = (base) => ({ base, planes: new Map(), fetchedAt: 0, okAt: 0, failures: 0, error: '', inflight: null });

/**
 * Fold one aircraft.json into the tracker: each plane's latest report and the path it has flown while we've
 * watched. A plane that's no longer listed, or whose position has gone stale, is dropped with its path.
 */
export function ingest(state, json, at = Date.now()) {
  const fresh = new Set();
  for (const a of json?.aircraft || []) {
    if (!a || typeof a.hex !== 'string' || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
    const age = Number.isFinite(a.seen_pos) ? Math.max(0, a.seen_pos) : 0;
    if (age > STALE_SECONDS) continue;
    const hex = a.hex.toLowerCase();
    fresh.add(hex);
    let p = state.planes.get(hex);
    if (!p) state.planes.set(hex, (p = { hex, trail: [] }));
    const ground = a.alt_baro === 'ground';
    Object.assign(p, {
      flight: String(a.flight || '').trim(),
      type: String(a.t || '').trim(),
      category: String(a.category || ''),
      ground,
      alt: ground ? 0 : Number.isFinite(a.alt_baro) ? a.alt_baro : Number.isFinite(a.alt_geom) ? a.alt_geom : null,
      gs: Number.isFinite(a.gs) ? a.gs : null,
      track: Number.isFinite(a.track) ? a.track : Number.isFinite(a.true_heading) ? a.true_heading : null,
      rate: Number.isFinite(a.baro_rate) ? a.baro_rate : Number.isFinite(a.geom_rate) ? a.geom_rate : null,
      lat: a.lat,
      lon: a.lon,
      posAt: at - age * 1000,
    });
    const last = p.trail[p.trail.length - 1];
    if (!last || last[0] !== a.lat || last[1] !== a.lon) {
      p.trail.push([a.lat, a.lon]);
      if (p.trail.length > MAX_TRAIL) p.trail.splice(0, p.trail.length - MAX_TRAIL);
    }
  }
  for (const hex of state.planes.keys()) if (!fresh.has(hex)) state.planes.delete(hex);
}

/** Drop planes whose last position is stale (while the tracker isn't answering). */
function pruneStale(state, at = Date.now()) {
  for (const [hex, p] of state.planes) if (at - p.posAt > STALE_SECONDS * 1000) state.planes.delete(hex);
}

/** Fetch the aircraft list if the last fetch is a second old; never waits for it. */
export function refreshTracker(state, { fetchImpl = fetch, interval = 1000 } = {}) {
  if (state.inflight || Date.now() - state.fetchedAt < interval) return state.inflight;
  state.fetchedAt = Date.now();
  state.inflight = getJson(new URL('data/aircraft.json', state.base), fetchImpl, 5000)
    .then((json) => {
      // Paths from before a long gap (nobody watching, or the tracker down) would jump across it: start afresh.
      if (Date.now() - state.okAt > STALE_SECONDS * 1000) state.planes.clear();
      ingest(state, json);
      if (state.error) log.info('air traffic: the tracker is answering again');
      Object.assign(state, { okAt: Date.now(), failures: 0, error: '' });
    })
    .catch((e) => {
      state.failures++;
      if (state.failures >= 3 && !state.error) {
        state.error = e.message;
        log.warn(`air traffic: the tracker isn't answering (${e.message}); showing the map without planes`);
      }
      pruneStale(state);
    })
    .finally(() => { state.inflight = null; });
  return state.inflight;
}

const trackers = new Map(); // channel id -> tracker state

/** The channel's tracker, polled while the channel is drawing (started afresh if its address changed). */
export function trackerFor(channelId, base) {
  let t = trackers.get(channelId);
  if (!t || t.base !== base) trackers.set(channelId, (t = createTracker(base)));
  return t;
}

/**
 * Where a plane is at time `t` (ms): its last reported position carried forward along its track at its
 * ground speed, for at most MAX_EXTRAPOLATE_SECONDS. Planes on the ground stay where they were seen.
 */
export function positionAt(p, t) {
  const dt = Math.max(0, Math.min(MAX_EXTRAPOLATE_SECONDS, (t - p.posAt) / 1000));
  if (!dt || p.ground || !(p.gs > 0) || !Number.isFinite(p.track)) return { lat: p.lat, lon: p.lon };
  const metres = p.gs * 0.514444 * dt;
  const tr = (p.track * Math.PI) / 180;
  return {
    lat: p.lat + (metres * Math.cos(tr)) / 111320,
    lon: p.lon + (metres * Math.sin(tr)) / (111320 * Math.cos((p.lat * Math.PI) / 180)),
  };
}

// ---------------------------------------------------------------------------
// the map

/** Web Mercator pixel coordinates of a point at `zoom` (256-pixel tiles). */
export function worldPx(lat, lon, zoom) {
  const n = TILE * 2 ** zoom;
  const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  return { x: ((lon + 180) / 360) * n, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n };
}

/**
 * The map's view for a frame: centred on `center`, at `zoom` as seen at 1080 lines (a 720p channel shows
 * the same area, smaller). `project(lat, lon)` gives frame pixels.
 */
export function makeView(center, zoom, width, height) {
  const c = worldPx(center.lat, center.lon, zoom);
  const k = height / BASE_H;
  return {
    center, zoom, width, height, k,
    metresPerPx: (EARTH * Math.cos((center.lat * Math.PI) / 180)) / 2 ** zoom / k,
    project(lat, lon) {
      const p = worldPx(lat, lon, zoom);
      return { x: (p.x - c.x) * k + width / 2, y: (p.y - c.y) * k + height / 2 };
    },
  };
}

/** How many miles across the map is at `zoom`, at latitude `lat`. */
export const mapMiles = (lat, zoom) => (BASE_W * EARTH * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom / 1609.344;

const ffmpeg = (args, what, { buffer = false } = {}) => new Promise((resolve, reject) => execFile(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args],
  { timeout: 60000, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024 },
  (err, stdout, stderr) => (err ? reject(new Error(`Could not draw ${what}: ${String(stderr || err.message).trim().split('\n').pop()}`)) : resolve(stdout))));

const maps = new Map(); // cache file -> promise, so two songs starting together fetch the tiles once

/**
 * The satellite map around `center` at `zoom`, 1920x1080, stitched from map tiles and kept in `dir` (one
 * file per place, zoom and imagery). Resolves to the file's path.
 */
export function satelliteMap({ center, zoom, imagery }, { dir, fetchImpl = fetch } = {}) {
  const src = IMAGERY[imagery] || IMAGERY.google;
  const key = `${imagery in IMAGERY ? imagery : 'google'}-z${zoom}-${center.lat.toFixed(4)}_${center.lon.toFixed(4)}`;
  const file = path.join(dir, `map-${key}.png`);
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (maps.has(file)) return maps.get(file);
  const job = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const c = worldPx(center.lat, center.lon, zoom);
    const x0 = c.x - BASE_W / 2;
    const y0 = c.y - BASE_H / 2;
    const n = 2 ** zoom;
    const tiles = [];
    for (let ty = Math.floor(y0 / TILE); ty <= Math.floor((y0 + BASE_H - 1) / TILE); ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = Math.floor(x0 / TILE); tx <= Math.floor((x0 + BASE_W - 1) / TILE); tx++) {
        tiles.push({ tx, ty, x: Math.round(tx * TILE - x0), y: Math.round(ty * TILE - y0) });
      }
    }
    let failed = 0;
    let lastError = '';
    const queue = [...tiles];
    const worker = async () => {
      for (let t; (t = queue.shift());) {
        const x = ((t.tx % n) + n) % n;
        try {
          const res = await fetchImpl(src.url(x, t.ty, zoom), { headers: UA, signal: AbortSignal.timeout(20000) });
          const type = res.headers.get('content-type') || '';
          if (!res.ok || !type.startsWith('image/')) throw new Error(res.ok ? 'not a picture' : `HTTP ${res.status}`);
          t.uri = `data:${type.split(';')[0]};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
        } catch (e) {
          failed++;
          lastError = e.message;
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (failed === tiles.length) throw new Error(`Couldn't download the satellite map (${lastError})`);
    if (failed) log.warn(`air traffic: ${failed} of ${tiles.length} map tiles didn't download (${lastError}); they are left dark`);
    const svg = [`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${BASE_W}" height="${BASE_H}" viewBox="0 0 ${BASE_W} ${BASE_H}">`,
      `<rect width="${BASE_W}" height="${BASE_H}" fill="#0b1220"/>`,
      ...tiles.filter((t) => t.uri).map((t) => `<image x="${t.x}" y="${t.y}" width="${TILE}" height="${TILE}" xlink:href="${t.uri}"/>`),
      '</svg>'].join('\n');
    const svgFile = path.join(dir, `map-${key}.svg`);
    const tmp = path.join(dir, `map-${key}.tmp.png`);
    fs.writeFileSync(svgFile, svg);
    try {
      await ffmpeg(['-i', svgFile, '-frames:v', '1', '-update', '1', tmp], 'the map');
      if (!failed) fs.renameSync(tmp, file); // a map with holes is used this once and fetched again next song
      else return tmp;
    } finally {
      fs.rmSync(svgFile, { force: true });
    }
    return file;
  })();
  maps.set(file, job);
  job.finally(() => maps.delete(file)).catch(() => {});
  return job;
}

// ---------------------------------------------------------------------------
// the pictures

/** Where things go on the frame: the title box, the bottom bar, the clock's corner. */
export function aircraftLayout(width = 1920, height = 1080) {
  const S = width / 1920;
  const px = (n) => Math.round(n * S);
  return {
    S, px,
    box: { x: px(40), y: px(36), w: px(600), h: px(122) },
    barY: px(1002),
    clockBox: { x: px(1200), y: px(1002), w: px(640), h: height - px(1002) },
  };
}

/**
 * The parts of the picture that stay put for a song, drawn over the map: a light shade, the title box, the
 * home marker at the antenna, a scale bar, the imagery credit and the bottom bar with the song.
 */
export function aircraftChrome({ width, height, view, nowPlaying = '', credit = '' }) {
  const L = aircraftLayout(width, height);
  const { px, box } = L;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">`];
  out.push(`<rect width="${width}" height="${height}" fill="#000" fill-opacity="0.18"/>`);
  out.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${px(14)}" fill="#080c16" fill-opacity="0.74"/>`);
  out.push(`<circle cx="${box.x + px(36)}" cy="${box.y + px(44)}" r="${px(9)}" fill="#ff3b30"/>`);
  out.push(`<text x="${box.x + px(58)}" y="${box.y + px(56)}" fill="#fff" font-size="${px(34)}" font-weight="700" letter-spacing="${px(2)}">LIVE AIR TRAFFIC</text>`);
  // The antenna.
  const home = view.project(view.center.lat, view.center.lon);
  out.push(`<g transform="translate(${r1(home.x)},${r1(home.y)})"><circle r="${px(7)}" fill="#fff" stroke="#111" stroke-width="${px(2)}"/><circle r="${px(2.5)}" fill="#111"/></g>`);
  // Scale bar: the longest round distance that fits in about 260 pixels.
  const milesPerPx = view.metresPerPx / 1609.344;
  const miles = [0.25, 0.5, 1, 2, 5, 10, 20, 50].filter((m) => m / milesPerPx <= px(260)).pop() || 0.25;
  const len = Math.round(miles / milesPerPx);
  const sx = width - px(48) - len;
  const sy = L.barY - px(28);
  out.push(`<g stroke="#fff" stroke-width="${px(3)}" fill="none" stroke-linecap="square"><path d="M${sx},${sy - px(8)} V${sy} H${sx + len} V${sy - px(8)}"/></g>`);
  out.push(`<text x="${sx + len / 2}" y="${sy - px(12)}" fill="#fff" font-size="${px(18)}" font-weight="700" text-anchor="middle" stroke="#000" stroke-width="${px(4)}" stroke-opacity="0.6" paint-order="stroke">${miles < 1 ? `${miles} mi` : `${miles} mile${miles === 1 ? '' : 's'}`}</text>`);
  if (credit) out.push(`<text x="${px(48)}" y="${L.barY - px(16)}" fill="#fff" fill-opacity="0.85" font-size="${px(16)}" stroke="#000" stroke-width="${px(3)}" stroke-opacity="0.5" paint-order="stroke">${esc(credit)}</text>`);
  out.push(`<rect x="0" y="${L.barY}" width="${width}" height="${height - L.barY}" fill="#080c16" fill-opacity="0.82"/>`);
  if (nowPlaying) out.push(`<text x="${px(48)}" y="${L.barY + px(48)}" fill="#c9ced9" font-size="${px(24)}">♪ ${esc(nowPlaying)}</text>`);
  out.push('</svg>');
  return out.join('\n');
}

/** tar1090's altitude colours: orange near the ground, green through the middle, purple at cruise. */
export function altitudeColor(p, light = 55) {
  if (p.ground) return 'hsl(0, 0%, 70%)';
  if (p.alt == null) return 'hsl(0, 0%, 85%)';
  const stops = [[0, 20], [2000, 20], [10000, 140], [40000, 300]];
  const a = Math.max(0, Math.min(40000, p.alt));
  let hue = 300;
  for (let i = 1; i < stops.length; i++) {
    if (a <= stops[i][0]) {
      const [a0, h0] = stops[i - 1];
      const [a1, h1] = stops[i];
      hue = h0 + ((h1 - h0) * (a - a0)) / (a1 - a0 || 1);
      break;
    }
  }
  return `hsl(${Math.round(hue)}, 85%, ${light}%)`;
}

const isHeli = (p) => p.category === 'A7';
const PLANE = 'M0,-15 L2.2,-10 L2.2,-3.5 L13,2.5 L13,5.5 L2.2,3 L2,9 L5.5,12 L5.5,14.5 L0,13.2 L-5.5,14.5 L-5.5,12 L-2,9 L-2.2,3 L-13,5.5 L-13,2.5 L-2.2,-3.5 L-2.2,-10 Z';
const SIZE = { A1: 0.85, A2: 1, A3: 1.15, A4: 1.25, A5: 1.35, A6: 1.1, B1: 0.75, B4: 0.8, B6: 0.7 };

/** "12,300 ft ↑ · 250 kt" (or "on the ground · 12 kt"). */
export function planeDetail(p) {
  const parts = [];
  if (p.ground) parts.push('on the ground');
  else if (p.alt != null) parts.push(`${Math.round(p.alt).toLocaleString('en-US')} ft${p.rate >= 300 ? ' ↑' : p.rate <= -300 ? ' ↓' : ''}`);
  if (p.gs != null) parts.push(`${Math.round(p.gs)} kt`);
  return parts.join(' · ');
}

/**
 * The planes at time `at` (ms), on a transparent frame: each path in its altitude colour, the plane (or
 * helicopter) pointing along its track, and its callsign, altitude and speed. The count goes in the title box.
 */
export function aircraftOverlay(planes, { width, height, view, at = Date.now(), error = '' }) {
  const L = aircraftLayout(width, height);
  const { px, box } = L;
  const margin = px(40);
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">`];
  // Planes stay on the map, off the bar along the bottom.
  out.push(`<clipPath id="map"><rect width="${width}" height="${L.barY}"/></clipPath><g clip-path="url(#map)">`);
  const shown = [];
  for (const p of planes) {
    const pos = positionAt(p, at);
    const here = view.project(pos.lat, pos.lon);
    // The path: every point we've seen, thinned to one per couple of pixels, ending where the plane is now.
    const pts = [];
    let prev = null;
    for (const [lat, lon] of p.trail) {
      const q = view.project(lat, lon);
      if (prev && Math.abs(q.x - prev.x) + Math.abs(q.y - prev.y) < 2) continue;
      pts.push(`${r1(q.x)},${r1(q.y)}`);
      prev = q;
    }
    pts.push(`${r1(here.x)},${r1(here.y)}`);
    if (pts.length > 1) out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${altitudeColor(p, 60)}" stroke-width="${px(3)}" stroke-opacity="0.85" stroke-linejoin="round" stroke-linecap="round"/>`);
    if (here.x < -margin || here.y < -margin || here.x > width + margin || here.y > L.barY + margin) continue;
    shown.push({ p, here });
  }
  for (const { p, here } of shown) {
    const color = altitudeColor(p);
    const rot = Number.isFinite(p.track) ? Math.round(p.track) : 0;
    const scale = r1(((isHeli(p) ? 1.3 : SIZE[p.category] || 1) * L.S) * 1.25 * 100) / 100;
    const g = `transform="translate(${r1(here.x)},${r1(here.y)}) rotate(${rot}) scale(${scale})"`;
    if (isHeli(p)) {
      out.push(`<g ${g} stroke="#0b0f18" stroke-width="1.4"><path d="M-1.2,4 L-1.2,16 L1.2,16 L1.2,4 Z M-4,15 L4,15" fill="${color}"/><ellipse rx="5" ry="7" fill="${color}"/><path d="M-13,-13 L13,13 M-13,13 L13,-13" stroke="${color}" stroke-width="2"/></g>`);
    } else if (Number.isFinite(p.track)) {
      out.push(`<path ${g} d="${PLANE}" fill="${color}" stroke="#0b0f18" stroke-width="1.3" stroke-linejoin="round"/>`);
    } else {
      out.push(`<circle cx="${r1(here.x)}" cy="${r1(here.y)}" r="${px(7)}" fill="${color}" stroke="#0b0f18" stroke-width="${px(2)}"/>`);
    }
    const name = p.flight || p.hex.toUpperCase();
    const lx = r1(here.x + px(20));
    const halo = `stroke="#000" stroke-width="${px(4)}" stroke-opacity="0.7" paint-order="stroke" stroke-linejoin="round"`;
    out.push(`<text x="${lx}" y="${r1(here.y - px(4))}" fill="#fff" font-size="${px(20)}" font-weight="700" ${halo}>${esc(name)}${p.type ? `<tspan dx="${px(8)}" fill="#c9ced9" font-weight="400">${esc(p.type)}</tspan>` : ''}</text>`);
    const detail = planeDetail(p);
    // The climb and descent arrows aren't in the card font; DejaVu draws them full size.
    const arrows = esc(detail).replace(/[↑↓]/, (a) => `<tspan font-family="'DejaVu Sans'" font-weight="700">${a}</tspan>`);
    if (detail) out.push(`<text x="${lx}" y="${r1(here.y + px(18))}" fill="${altitudeColor(p, 78)}" font-size="${px(17)}" ${halo}>${arrows}</text>`);
  }
  out.push('</g>');
  const helis = shown.filter((s) => isHeli(s.p)).length;
  const planesIn = shown.length - helis;
  const count = error && !planes.length ? 'The tracker isn\'t answering: map only for now'
    : !shown.length ? 'Quiet skies: nothing in view right now'
    : [planesIn ? `${planesIn} aircraft` : '', helis ? `${helis} helicopter${helis === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ') + ' in view';
  out.push(`<text x="${box.x + px(28)}" y="${box.y + px(98)}" fill="#c9ced9" font-size="${px(24)}">${esc(count)}</text>`);
  out.push('</svg>');
  return { svg: out.join('\n'), shown: shown.length };
}

/** Rasterise an overlay SVG to a 32-bit BMP (with transparency) for the playout's pipe. */
export async function rasterizeOverlay(svg, file) {
  fs.writeFileSync(file, svg);
  try {
    return await ffmpeg(['-i', file, '-frames:v', '1', '-pix_fmt', 'bgra', '-f', 'image2pipe', '-c:v', 'bmp', 'pipe:1'], 'the planes', { buffer: true });
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * One frame of planes for `at`: polls the tracker (without waiting) and draws what it last heard. A frame the
 * renderer chokes on is drawn again without the planes, so the channel keeps going.
 */
export async function drawPlanes(tracker, view, { at, file }) {
  refreshTracker(tracker);
  const planes = [...tracker.planes.values()];
  try {
    return await rasterizeOverlay(aircraftOverlay(planes, { width: view.width, height: view.height, view, at, error: tracker.error }).svg, file);
  } catch (e) {
    log.warn(`air traffic: ${e.message}`);
    return rasterizeOverlay(aircraftOverlay([], { width: view.width, height: view.height, view, at }).svg, file);
  }
}
