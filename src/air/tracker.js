// The user's own ADS-B receiver, as its tar1090 page (or readsb) serves it: which planes it hears, where they
// are, what they are and where they have been. Only the user's server is asked; nothing here goes anywhere else.

import zlib from 'node:zlib';
import { log, VERSION } from '../config.js';
import { countryOf } from './countries.js';

const UA = { 'user-agent': `BasicCable/${VERSION}` };
export const STALE_SECONDS = 60; // a position this old is a plane the receiver has lost
const MAX_EXTRAPOLATE_SECONDS = 20;
export const TRAIL_MS = 30 * 60e3; // how much of a plane's path is kept
const TRAIL_GAP_MS = 3 * 60e3; // a hole this long in a path: only what came after it is one flight
const HISTORY_FILES = 8;
const MAX_JSON_BYTES = 64 * 1048576;
const DB_FILES_KEPT = 24;
const DB_RETRY_MS = 10 * 60e3;

async function getText(url, fetchImpl, timeoutMs) {
  const res = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let buf = Buffer.from(await res.arrayBuffer());
  // tar1090 keeps its history as .gz files, and some web servers hand them over without saying so.
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_JSON_BYTES });
  if (buf.length > MAX_JSON_BYTES) throw new Error('answer too large');
  return buf.toString('utf8');
}
const getJson = async (url, fetchImpl, timeoutMs = 5000) => JSON.parse(await getText(url, fetchImpl, timeoutMs));
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const num = (...vs) => vs.find((v) => Number.isFinite(v)) ?? null;

// ---------------------------------------------------------------------------
// finding the tracker

/**
 * The tracker's base address from what the user typed: "10.0.0.5:8080", "http://host/tar1090/" or a link to
 * its data/aircraft.json all come out as "http://host:port/path/".
 */
export function trackerBase(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('Enter the address of your tar1090 page');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new Error('That is not an address'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('The address must start with http:// or https://');
  if (u.username || u.password) throw new Error('Leave the user name and password out of the address');
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/\/data\/(aircraft|receiver)\.json$/i, '/').replace(/\/index\.html?$/i, '/').replace(/\/*$/, '/');
  return u.toString();
}

/** Where to look for tar1090: the address as typed and, when that's only a host, the places it's usually at. */
export function trackerPlaces(raw) {
  const base = trackerBase(raw);
  const u = new URL(base);
  if (u.port || u.pathname !== '/') return [base];
  return [...new Set([base, `${u.protocol}//${u.host}/tar1090/`, ...[':8080/', ':8080/tar1090/', ':8504/', ':8504/tar1090/', ':8078/'].map((p) => `http://${u.host}${p}`)])];
}

/**
 * Find the tracker and ask where its antenna is. Resolves to { url, center, version, aircraft }; `center` is
 * null when the receiver doesn't share its location. Throws with a message for the user.
 */
export async function findTracker(raw, { fetchImpl = fetch } = {}) {
  const places = trackerPlaces(raw);
  const answers = await Promise.all(places.map(async (url) => {
    try {
      const j = await getJson(new URL('data/aircraft.json', url), fetchImpl);
      return Array.isArray(j?.aircraft) ? { url, aircraft: j.aircraft.length } : { error: 'no aircraft list there' };
    } catch (e) { return { error: e.name === 'TimeoutError' ? 'no answer' : e.message }; }
  }));
  const hit = answers.find((a) => a.url);
  if (!hit) {
    throw new Error(places.length > 1
      ? `No tar1090 found at ${new URL(places[0]).host}: tried the usual ports and folders. Add the port, like ${new URL(places[0]).host}:8080`
      : `No tar1090 found at that address (${answers[0].error})`);
  }
  const rec = await getJson(new URL('data/receiver.json', hit.url), fetchImpl).catch(() => null);
  const r5 = (n) => Math.round(n * 1e5) / 1e5;
  const known = Number.isFinite(rec?.lat) && Number.isFinite(rec?.lon) && (rec.lat !== 0 || rec.lon !== 0);
  return { ...hit, center: known ? { lat: r5(rec.lat), lon: r5(rec.lon) } : null, version: text(rec?.version, 40).split(' ')[0] };
}

// ---------------------------------------------------------------------------
// what each plane is

/**
 * Registrations and models from the database tar1090 itself uses, asked of the user's own server: files named
 * after the first digits of the address, each listing the longer names that exist under it ("children").
 */
export function createRegistry(base, { fetchImpl = fetch } = {}) {
  const known = new Map(); // hex -> { reg, type, long, desc, military } or null when it isn't listed
  const files = new Map(); // name -> parsed file, the last few used
  const waiting = new Set();
  let folder = null;
  let types = {};
  let busy = null;
  let failedAt = 0;

  const file = async (name) => {
    if (files.has(name)) { const f = files.get(name); files.delete(name); files.set(name, f); return f; }
    const f = await getJson(new URL(`${folder}/${name}.js`, base), fetchImpl, 10000);
    files.set(name, f);
    if (files.size > DB_FILES_KEPT) files.delete(files.keys().next().value);
    return f;
  };
  const open = async () => {
    const m = (await getText(new URL(base), fetchImpl, 8000)).match(/databaseFolder\s*=\s*["']([\w./-]+)["']/);
    if (!m || m[1].includes('..')) throw new Error('its page names no aircraft database');
    folder = m[1].replace(/^\/+|\/+$/g, '');
    types = await file('icao_aircraft_types2').catch(() => ({}));
    files.delete('icao_aircraft_types2');
  };
  const find = async (hex) => {
    const H = hex.toUpperCase();
    for (let n = 1; n <= 5; n++) {
      const f = await file(H.slice(0, n));
      const row = f[H.slice(n)];
      if (row) return row;
      if (!Array.isArray(f.children) || !f.children.includes(H.slice(0, n + 1))) return null;
    }
    return null;
  };
  const work = async () => {
    if (!folder) await open();
    for (const hex of waiting) {
      const row = await find(hex);
      waiting.delete(hex);
      const t = text(row?.[1], 8);
      known.set(hex, row ? { reg: text(row[0], 12), type: t, long: text(types[t]?.[0] || row[3], 60), desc: text(types[t]?.[1], 6), military: String(row[2] || '')[0] === '1' } : null);
      if (known.size > 5000) known.delete(known.keys().next().value);
    }
  };
  return {
    /** What's known about an address right now; asks for it in the background if nothing is yet. */
    get(hex) {
      if (known.has(hex)) return known.get(hex);
      if (!/^[0-9a-f]{6}$/.test(hex)) return null;
      waiting.add(hex);
      if (!busy && Date.now() - failedAt > DB_RETRY_MS) {
        busy = work().catch((e) => {
          failedAt = Date.now();
          waiting.clear();
          log.warn(`plane radar: couldn't read the tracker's aircraft database (${e.message}); planes show their callsign until it can be read`);
        }).finally(() => { busy = null; });
      }
      return null;
    },
    describe: (type) => types[type] || null,
    settled: () => busy || Promise.resolve(),
  };
}

// ---------------------------------------------------------------------------
// where each plane is

export const createTracker = (base, opts = {}) => ({
  base, planes: new Map(), registry: createRegistry(base, opts), fetchedAt: 0, okAt: 0, failures: 0, error: '', inflight: null, history: null, skew: 0,
});

const ALARMS = { 7500: 'HIJACKING', 7600: 'RADIO FAILURE', 7700: 'EMERGENCY' };
const EMERGENCIES = { general: 'EMERGENCY', minfuel: 'LOW FUEL', nordo: 'RADIO FAILURE', unlawful: 'HIJACKING', downed: 'AIRCRAFT DOWN' };

/** Cut a path to the last TRAIL_MS, and to what follows the last long hole in it. */
function tidyTrail(trail, at) {
  let from = 0;
  for (let i = 0; i < trail.length; i++) if (trail[i][2] < at - TRAIL_MS || (i && trail[i][2] - trail[i - 1][2] > TRAIL_GAP_MS)) from = trail[i][2] < at - TRAIL_MS ? i + 1 : i;
  if (from) trail.splice(0, from);
}

/**
 * Fold one aircraft.json into the tracker: each plane's latest report and the path it has flown. A plane that's
 * no longer listed, or whose position has gone stale, is dropped with its path.
 */
export function ingest(state, json, at = Date.now()) {
  const fresh = new Set();
  if (Number.isFinite(json?.now)) state.skew = at - json.now * 1000; // the receiver's clock may be off
  for (const a of json?.aircraft || []) {
    if (!a || typeof a.hex !== 'string' || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
    const age = Number.isFinite(a.seen_pos) ? Math.max(0, a.seen_pos) : 0;
    const category = text(a.category, 2);
    if (age > STALE_SECONDS || category[0] === 'C') continue; // C: vehicles and masts on the ground
    const hex = a.hex.toLowerCase().slice(0, 8);
    fresh.add(hex);
    let p = state.planes.get(hex);
    if (!p) state.planes.set(hex, (p = { hex, country: countryOf(hex), trail: [], what: null }));
    const ground = a.alt_baro === 'ground';
    // Some receivers name the plane themselves (readsb with --db-file).
    if (a.r || a.t) p.told = { reg: text(a.r, 12), type: text(a.t, 8), long: text(a.desc, 60), military: !!(a.dbFlags & 1) };
    Object.assign(p, {
      flight: text(a.flight, 8), category, ground,
      alt: ground ? 0 : num(a.alt_baro, a.alt_geom), gs: num(a.gs), track: num(a.track, a.true_heading), rate: num(a.baro_rate, a.geom_rate),
      alarm: ALARMS[a.squawk] || EMERGENCIES[a.emergency] || '',
      lat: a.lat, lon: a.lon, posAt: at - age * 1000,
    });
    const last = p.trail[p.trail.length - 1];
    if (!last || last[0] !== a.lat || last[1] !== a.lon) p.trail.push([a.lat, a.lon, p.posAt]);
    tidyTrail(p.trail, at);
  }
  for (const hex of state.planes.keys()) if (!fresh.has(hex)) state.planes.delete(hex);
}

/** Put the paths from tar1090's history (`snapshots`: [{ now, aircraft }]) in front of the ones we've seen. */
export function seedTrails(state, snapshots, at = Date.now()) {
  const seen = new Map();
  for (const s of snapshots) {
    const t = Number(s?.now) * 1000 + state.skew;
    if (!(t > at - TRAIL_MS)) continue;
    for (const a of s.aircraft || []) {
      const [hex, lat, lon] = Array.isArray(a) ? [a[0], a[4], a[5]] : [a?.hex, a?.lat, a?.lon];
      if (!state.planes.has(hex) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (!seen.has(hex)) seen.set(hex, []);
      seen.get(hex).push([lat, lon, t]);
    }
  }
  for (const [hex, points] of seen) {
    const p = state.planes.get(hex);
    const from = p.trail[0]?.[2] ?? at;
    points.sort((a, b) => a[2] - b[2]);
    p.trail = [...points.filter((q, i) => q[2] < from - 1000 && (!i || q[0] !== points[i - 1][0] || q[1] !== points[i - 1][1])), ...p.trail];
    tidyTrail(p.trail, at);
  }
}

/** The paths flown before we started watching, from the files behind tar1090's own trails. Not every setup has them. */
async function loadHistory(state, fetchImpl) {
  const list = (await getJson(new URL('chunks/chunks.json', state.base), fetchImpl))?.chunks;
  if (!Array.isArray(list)) return;
  const names = list.filter((n) => /^[\w.-]+$/.test(n)).slice(-HISTORY_FILES);
  const parts = await Promise.all(names.map((n) => getJson(new URL(`chunks/${n}`, state.base), fetchImpl, 8000).catch(() => null)));
  seedTrails(state, parts.flatMap((p) => p?.files || []));
}

function pruneStale(state, at = Date.now()) {
  for (const [hex, p] of state.planes) if (at - p.posAt > STALE_SECONDS * 1000) state.planes.delete(hex);
}

/** Fetch the aircraft list if the last fetch is a second old; callers needn't wait for it. */
export function refreshTracker(state, { fetchImpl = fetch, interval = 1000 } = {}) {
  if (state.inflight || Date.now() - state.fetchedAt < interval) return state.inflight;
  state.fetchedAt = Date.now();
  state.inflight = getJson(new URL('data/aircraft.json', state.base), fetchImpl)
    .then((json) => {
      if (!Array.isArray(json?.aircraft)) throw new Error('no aircraft list in its answer');
      // After a while without looking (nobody watching, or the tracker down), paths would jump: start afresh.
      const afresh = Date.now() - state.okAt > STALE_SECONDS * 1000;
      if (afresh) state.planes.clear();
      ingest(state, json);
      if (state.error) log.info('plane radar: the tracker is answering again');
      Object.assign(state, { okAt: Date.now(), failures: 0, error: '' });
      if (afresh) state.history = loadHistory(state, fetchImpl).catch((e) => log.debug(`plane radar: no earlier paths (${e.message})`));
    })
    .catch((e) => {
      state.failures++;
      if (state.failures >= 3 && !state.error) {
        state.error = e.message;
        log.warn(`plane radar: the tracker isn't answering (${e.message})`);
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

/** What a plane is: { reg, type, long, desc, military }, from the receiver or else its database. */
export function identify(state, p) {
  const db = p.told?.type && p.told.reg ? null : state.registry.get(p.hex);
  const type = p.told?.type || db?.type || '';
  const about = state.registry.describe(type);
  return {
    reg: p.told?.reg || db?.reg || '', type, long: about?.[0] || db?.long || p.told?.long || '', desc: about?.[1] || db?.desc || '',
    military: !!(p.told?.military || db?.military),
  };
}

export const isHelicopter = (p) => p.category === 'A7' || /^[HG]\d/.test(p.desc || '');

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
