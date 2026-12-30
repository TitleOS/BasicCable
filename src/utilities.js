// Utility channels: channels Basic Cable generates itself instead of playing files, such as the local weather
// forecast with music. Each is an ordinary channel row whose options.utility says what it is; the scheduler
// fills its guide with hourly blocks and the runner draws it live.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DateTime } from 'luxon';
import { store } from './db.js';
import { config, log } from './config.js';
import { geocode, fetchForecast, UNITS, MIN_DAYS, MAX_DAYS } from './weather.js';
import { weatherCard } from './weathercard.js';
import { ensureSet, setStatus, knownSet } from './music.js';
import { DEFAULT_SOURCES, MAX_FEEDS, checkFeed, feedUrl, activeSources, fetchHeadlines, sourceStatus, bingImages, keptBingImages } from './news.js';
import { newsCard, newsLayout, tickerStrip } from './newscard.js';
import { STATES, EVENT_SPORTS, DEFAULT_OTA, parseOta, ensureTeamIndex, indexStatus, sportsCards, paginate, selectedTeams } from './sports.js';
import { sportsPage, sportsLayout } from './sportscard.js';
import { findTracker, trackerBase, trackerFor, refreshTracker, identify } from './air/tracker.js';
import { stitchedMap, mapCredit } from './air/maps.js';
import { beamLoop, BEAM } from './air/beam.js';
import { drawSvg } from './air/draw.js';
import * as air from './air/picture.js';

const HOUR = 3600e3;
const FORECAST_TTL = 15 * 60 * 1000;

export const UTILITY_KINDS = {
  weather: {
    name: 'Weather',
    channelName: 'Weather',
    description: 'Current conditions and the forecast for your area, with classical music. Highs with the sunrise time, lows with tonight\'s moon, and how the humidity will feel.',
    defaults: { place: '', days: 5, units: 'F', music: 'classical' },
  },
  news: {
    name: 'News',
    channelName: 'News',
    description: 'Headlines from AP, NPR and PBS, and any RSS feeds you add, scrolling over Bing\'s picture of the day, with jazz played quietly.',
    defaults: { sources: { ap: true, npr: true, pbs: true }, feeds: [], music: 'jazz' },
    musicGainDb: -9, // the user asked for the music low
  },
  sports: {
    name: 'Sports',
    channelName: 'Sports',
    description: 'Scorecards for the teams in your state, pro and college, men\'s and women\'s: each team\'s last game, who it played, the final score and the date. A game in progress shows LIVE with the score as it stands and the over-the-air channel carrying it. UFC, golf, tennis and racing can be added. Big band jazz plays underneath.',
    defaults: { state: '', teams: null, extras: {}, ota: {}, music: 'jazz' },
    musicGainDb: -6,
  },
  aircraft: {
    name: 'Plane Radar',
    channelName: 'Plane Radar',
    description: 'The planes and helicopters around you, live from your own ADS-B receiver (tar1090), on a map or a radar screen, with calm electronic music.',
    defaults: {
      url: '', look: 'satellite', rotate: false, range: 50, label: 'both', detail: 'auto', trails: 'full', altitudeColors: true,
      hideGround: true, minAlt: null, maxAlt: null, military: true, spotlight: true, hideHome: false, sweep: true, music: 'electronic',
    },
    musicGainDb: -6,
  },
};

export const SPORTS_PAGE_SECONDS = 12;

/** The plane radar's choices: key -> how the web page names it. */
export const AIR_CHOICES = {
  look: { satellite: 'Satellite map', street: 'Street map (dark)', radar: 'Modern radar' },
  range: { 10: '10 nautical miles', 25: '25 nautical miles', 50: '50 nautical miles', 100: '100 nautical miles', 150: '150 nautical miles' },
  label: { model: 'Model', flag: 'Country flag', both: 'Model and country flag' },
  detail: { auto: 'Automatic', none: 'Nothing', altitude: 'Altitude', speed: 'Altitude and speed', full: 'Callsign, altitude and speed' },
  trails: { off: 'Off', short: 'Last 2 minutes', full: 'Full' },
  music: { electronic: 'Electronic', jazz: 'Big band jazz', classical: 'Classical', own: 'Only my own files', none: 'No music' },
};
const AIR_SWITCHES = ['rotate', 'altitudeColors', 'hideGround', 'military', 'spotlight', 'hideHome', 'sweep'];
const AIR_LOOKS = Object.keys(AIR_CHOICES.look);

export const utilityOf = (channel) => channel?.options?.utility || null;
export const isUtilityItem = (item) => item?.type === 'utility';

/** The channel a utility kind runs on, if it's enabled. */
export function utilityChannel(kind) {
  return store.listChannels().find((c) => c.options?.utility?.kind === kind) || null;
}

/**
 * Validate a utility's settings; resolves the place (a network lookup) when it changed. For the news
 * channel, feeds that are new are fetched and checked: ones that aren't RSS or Atom are left out and listed
 * in `notes.rejected` ([{ url, reason }]) so the UI can say so, as the user asked.
 */
export async function utilityConfig(kind, body, previous = null, notes = {}) {
  const def = UTILITY_KINDS[kind];
  if (!def) throw Object.assign(new Error(`No utility channel called "${kind}"`), { status: 404 });
  const cfg = { ...def.defaults, ...(previous || {}), kind };
  if (kind === 'news') {
    if (body.music !== undefined) {
      if (!knownSet(String(body.music))) throw Object.assign(new Error('Unknown music set'), { status: 400 });
      cfg.music = String(body.music);
    }
    if (body.sources !== undefined) {
      if (!body.sources || typeof body.sources !== 'object') throw Object.assign(new Error('sources must be an object of source: true/false'), { status: 400 });
      cfg.sources = {};
      for (const key of Object.keys(DEFAULT_SOURCES)) cfg.sources[key] = body.sources[key] !== false && body.sources[key] !== 'false' && body.sources[key] !== 0;
    }
    if (body.feeds !== undefined) {
      const list = Array.isArray(body.feeds) ? body.feeds : String(body.feeds).split(/[\n,]+/);
      const known = new Map((previous?.feeds || []).map((f) => [f.url, f]));
      const feeds = [];
      const rejected = [];
      for (const raw of list.map((s) => (typeof s === 'string' ? s : s?.url)).map((s) => String(s || '').trim()).filter(Boolean)) {
        if (feeds.length >= MAX_FEEDS) { rejected.push({ url: raw, reason: `at most ${MAX_FEEDS} feeds` }); continue; }
        let url;
        try { url = feedUrl(raw); } catch (e) { rejected.push({ url: raw, reason: e.message }); continue; }
        if (feeds.some((f) => f.url === url)) continue;
        if (known.has(url)) { feeds.push(known.get(url)); continue; } // accepted before: no second check
        try {
          feeds.push(await checkFeed(url, { fetchImpl: notes.fetchImpl }));
        } catch (e) {
          rejected.push({ url: raw, reason: e.message });
        }
      }
      cfg.feeds = feeds;
      notes.rejected = rejected;
    }
    if (!activeSources(cfg).length) throw Object.assign(new Error('Turn on at least one source or add a feed'), { status: 400 });
  }
  if (kind === 'sports') {
    if (body.state !== undefined) {
      const st = String(body.state || '').trim().toUpperCase();
      if (!STATES[st]) throw Object.assign(new Error('Pick a state'), { status: 400 });
      if (st !== cfg.state) {
        // A new state starts from its own teams and, where known, its own over-the-air channels.
        cfg.teams = null;
        if (body.ota === undefined) cfg.ota = { ...(DEFAULT_OTA[st] || {}) };
      }
      cfg.state = st;
    }
    if (body.teams !== undefined) {
      if (body.teams === null) cfg.teams = null;
      else {
        if (!Array.isArray(body.teams)) throw Object.assign(new Error('teams must be a list of league:id keys'), { status: 400 });
        cfg.teams = [...new Set(body.teams.map(String).filter((k) => /^[a-z]+:\d+$/.test(k)))].slice(0, 200);
      }
    }
    if (body.extras !== undefined) {
      if (!body.extras || typeof body.extras !== 'object') throw Object.assign(new Error('extras must be an object of sport: true/false'), { status: 400 });
      cfg.extras = Object.fromEntries(Object.keys(EVENT_SPORTS).filter((k) => body.extras[k] === true || body.extras[k] === 'true').map((k) => [k, true]));
    }
    if (body.ota !== undefined) {
      try { cfg.ota = parseOta(body.ota); } catch (e) { throw Object.assign(new Error(e.message), { status: 400 }); }
    }
    if (body.music !== undefined) {
      if (!knownSet(String(body.music))) throw Object.assign(new Error('Unknown music set'), { status: 400 });
      cfg.music = String(body.music);
    }
    if (!cfg.state) throw Object.assign(new Error('Pick a state'), { status: 400 });
  }
  if (kind === 'aircraft') await aircraftConfig(cfg, body, notes);
  if (kind === 'weather') {
    if (body.days !== undefined) {
      const d = parseInt(body.days, 10);
      if (!(d >= MIN_DAYS && d <= MAX_DAYS)) throw Object.assign(new Error(`Forecast length must be ${MIN_DAYS} to ${MAX_DAYS} days`), { status: 400 });
      cfg.days = d;
    }
    if (body.units !== undefined) {
      const u = String(body.units).trim().toUpperCase().replace(/^°/, '');
      if (!UNITS.includes(u)) throw Object.assign(new Error('Units must be F, C or K'), { status: 400 });
      cfg.units = u;
    }
    if (body.music !== undefined) {
      if (!knownSet(String(body.music))) throw Object.assign(new Error('Unknown music set'), { status: 400 });
      cfg.music = String(body.music);
    }
    if (body.place !== undefined) {
      const place = String(body.place).trim();
      if (place !== cfg.place || !cfg.resolved) {
        if (!place) throw Object.assign(new Error('Enter a zip or postal code'), { status: 400 });
        try {
          cfg.resolved = await geocode(place);
        } catch (e) {
          throw Object.assign(new Error(e.message), { status: 400 });
        }
        cfg.place = place;
      }
    }
    if (!cfg.place || !cfg.resolved) throw Object.assign(new Error('Enter a zip or postal code'), { status: 400 });
  }
  return cfg;
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * The plane radar's settings. The tracker is looked for when its address is new; the picture is centred on the
 * coordinates the user typed or, without any, on the antenna's location as the tracker gives it.
 */
async function aircraftConfig(cfg, body, notes) {
  for (const [key, choices] of Object.entries(AIR_CHOICES)) {
    if (body[key] === undefined) continue;
    if (!Object.hasOwn(choices, String(body[key]))) throw bad(`${key} must be one of: ${Object.keys(choices).join(', ')}`);
    cfg[key] = key === 'range' ? Number(body[key]) : String(body[key]);
  }
  for (const key of AIR_SWITCHES) if (body[key] !== undefined) cfg[key] = body[key] === true || body[key] === 'true' || body[key] === 1;
  const number = (v, name, min, max) => {
    if (v === null || String(v).trim() === '') return null;
    const n = Number(String(v).trim());
    if (!Number.isFinite(n) || n < min || n > max) throw bad(`${name} must be a number from ${min} to ${max}`);
    return n;
  };
  if (body.minAlt !== undefined) cfg.minAlt = number(body.minAlt, 'Lowest altitude', 0, 100000);
  if (body.maxAlt !== undefined) cfg.maxAlt = number(body.maxAlt, 'Highest altitude', 0, 100000);
  if (cfg.minAlt != null && cfg.maxAlt != null && cfg.minAlt >= cfg.maxAlt) throw bad('The lowest altitude must be under the highest');
  if (body.lat !== undefined || body.lon !== undefined) {
    const lat = number(body.lat ?? '', 'Latitude', -85, 85);
    const lon = number(body.lon ?? '', 'Longitude', -180, 180);
    if ((lat === null) !== (lon === null)) throw bad('Enter both the latitude and the longitude, or neither');
    cfg.place = lat === null ? null : { lat, lon };
  }
  if (body.url !== undefined) {
    let typed;
    try { typed = trackerBase(body.url); } catch (e) { throw bad(e.message); }
    if (typed !== cfg.url && typed !== cfg.typed) {
      try {
        const found = await findTracker(body.url, { fetchImpl: notes.fetchImpl });
        Object.assign(cfg, { url: found.url, typed, antenna: found.center, tracker: { version: found.version } });
      } catch (e) { throw bad(e.message); }
    } else if (!cfg.antenna && !cfg.place) {
      cfg.antenna = (await findTracker(cfg.url, { fetchImpl: notes.fetchImpl }).catch(() => null))?.center || null; // it may share it by now
    }
  }
  if (!cfg.url) throw bad('Enter the address of your tar1090 page');
  cfg.center = cfg.place || cfg.antenna;
  if (!cfg.center) throw bad('Your tar1090 doesn\'t share its location. Enter your latitude and longitude below, then save again.');
}

/** What the web UI shows: every utility kind with its channel (if enabled), settings and music status. */
export function listUtilities() {
  return Object.entries(UTILITY_KINDS).map(([kind, def]) => {
    const channel = utilityChannel(kind);
    const cfg = channel ? { ...def.defaults, ...channel.options.utility } : { ...def.defaults, kind };
    return {
      kind, name: def.name, description: def.description, enabled: !!channel,
      channel: channel ? { id: channel.id, number: channel.number, name: channel.name, enabled: !!channel.enabled, resolution: channel.resolution } : null,
      config: { ...cfg, resolved: cfg.resolved || null },
      music: knownSet(cfg.music) ? setStatus(cfg.music) : null,
      sources: kind === 'news' ? sourceStatus(cfg) : undefined,
      defaultSources: kind === 'news' ? Object.fromEntries(Object.entries(DEFAULT_SOURCES).map(([k, d]) => [k, { name: d.name, url: d.url }])) : undefined,
      sports: kind === 'sports' ? {
        states: STATES, index: indexStatus(), defaultOta: DEFAULT_OTA,
        extras: Object.entries(EVENT_SPORTS).map(([k, d]) => ({ key: k, name: d.name })),
      } : undefined,
      aircraft: kind === 'aircraft' ? { choices: Object.fromEntries(Object.entries(AIR_CHOICES).map(([k, c]) => [k, Object.entries(c)])) } : undefined,
    };
  });
}

/** "AP, NPR and PBS" or "NPR, PBS and 2 feeds of your own": the sources a news config reads, for descriptions. */
export function sourcesLabel(cfg) {
  const names = activeSources(cfg).map((s) => s.tag);
  if (!names.length) return 'no sources';
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

// ---------------------------------------------------------------------------
// guide

/** The place as shown in the guide: "Saint Paul, MN". */
export function placeLabel(cfg) {
  const r = cfg?.resolved;
  return r ? [r.name, r.region].filter(Boolean).join(', ') : cfg?.place || '';
}

/** Hourly guide rows for a utility channel from `from` to `to`, aligned to the hour in `zone`. */
export function utilityRows(channel, from, to, zone) {
  const u = utilityOf(channel);
  if (!u) return [];
  const rows = [];
  let t = from;
  const { title, subtitle, description } = utilityText(u);
  while (t < to) {
    const end = Math.min(to, DateTime.fromMillis(t, { zone }).plus({ hours: 1 }).startOf('hour').toMillis());
    if (end <= t) break;
    rows.push({
      start: t, end, type: 'utility', meta_id: `utility:${u.kind}`, video_id: `utility:${u.kind}:${t}`,
      title, episode_title: subtitle, season: null, episode: null, poster: '', background: '',
      description, origin: 'utility', truncated: 0, cursor_prev: {},
    });
    t = end;
  }
  return rows;
}

/** How a utility's programs read in the guide and in Stremio: { title, subtitle, description }. */
export function utilityText(u) {
  if (u?.kind === 'weather') {
    const where = placeLabel(u);
    return { title: 'Local Forecast', subtitle: where, description: `Current conditions and the ${u.days}-day forecast for ${where || 'your area'}, with classical music.` };
  }
  if (u?.kind === 'news') {
    const srcs = sourcesLabel(u);
    return { title: 'Headlines', subtitle: activeSources(u).map((s) => s.tag).join(' · '), description: `The latest headlines from ${srcs}, over Bing's picture of the day, with jazz.` };
  }
  if (u?.kind === 'sports') {
    const where = STATES[u.state] || '';
    const extras = Object.keys(EVENT_SPORTS).filter((k) => u.extras?.[k]).map((k) => EVENT_SPORTS[k].label);
    return {
      title: 'Scoreboard', subtitle: where,
      description: `Final scores and live games for ${where || 'your state'}'s teams${extras.length ? `, plus ${extras.join(', ')}` : ''}, with big band jazz.`,
    };
  }
  if (u?.kind === 'aircraft') {
    const music = { electronic: ', with electronic music', jazz: ', with big band jazz', classical: ', with classical music' }[u.music] || '';
    return { title: 'Live Plane Radar', subtitle: `Within ${u.range} nautical miles`, description: `The planes and helicopters nearby, live from your own ADS-B receiver${music}.` };
  }
  const def = UTILITY_KINDS[u?.kind];
  return { title: def?.name || u?.kind || 'Utility', subtitle: '', description: def?.description || '' };
}

// ---------------------------------------------------------------------------
// weather data and the picture

const forecasts = new Map(); // channel id -> { at, forecast }

/** The channel's forecast, refreshed every 15 minutes; the last good one when the service is down. */
export async function utilityForecast(channel) {
  const u = utilityOf(channel);
  const hit = forecasts.get(channel.id);
  const key = `${u.resolved?.lat}|${u.resolved?.lon}|${u.days}`;
  if (hit && hit.key === key && Date.now() - hit.at < FORECAST_TTL) return hit.forecast;
  try {
    const forecast = await fetchForecast(u.resolved, { days: u.days });
    forecasts.set(channel.id, { at: Date.now(), key, forecast });
    return forecast;
  } catch (e) {
    if (hit && hit.key === key) {
      log.warn(`channel ${channel.number}: weather refresh failed (${e.message}); showing the forecast from ${Math.round((Date.now() - hit.at) / 60000)} min ago`);
      hit.at = Date.now() - FORECAST_TTL + 60000; // try again in a minute
      return hit.forecast;
    }
    throw new Error(`Weather service unavailable: ${e.message}`);
  }
}

/** Frame size for a channel: its target resolution, 16:9. */
export function frameSize(channel) {
  const h = [2160, 1440, 1080, 720, 576, 480].includes(channel.resolution) ? Math.min(1080, channel.resolution) : 1080;
  return { width: Math.round((h * 16) / 9 / 2) * 2, height: h };
}

const ffmpeg = (args, what) => new Promise((resolve, reject) => execFile(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args],
  { timeout: 60000 }, (err, _o, stderr) => (err ? reject(new Error(`Could not draw ${what}: ${(stderr || err.message).trim().split('\n').pop()}`)) : resolve())));

/**
 * Draw the channel's current picture into `dir` (via an SVG, rendered by ffmpeg's librsvg). The picture is
 * written as an uncompressed BMP: the playout loops it 25 times a second, and a BMP costs nothing to decode
 * where a PNG would take a good part of a core. Resolves to { png, clockBox, width, height } (`png` is the
 * picture's path, whatever its format), plus `ticker` for a channel with a scrolling strip (see the news
 * branch) and `audioGainDb` when the music is to play quieter.
 */
export async function renderUtilityFrame(channel, { nowPlaying = '', dir, name = 'frame' }) {
  const u = utilityOf(channel);
  const { width, height } = frameSize(channel);
  fs.mkdirSync(dir, { recursive: true });
  const svgFile = path.join(dir, `${name}.svg`);
  const png = path.join(dir, `${name}.bmp`);
  if (u.kind === 'weather') {
    const forecast = await utilityForecast(channel);
    const { svg, clockBox } = weatherCard(forecast, { unit: u.units, width, height, nowPlaying });
    fs.writeFileSync(svgFile, svg);
    await ffmpeg(['-i', svgFile, '-frames:v', '1', '-pix_fmt', 'bgr24', '-update', '1', png], 'the forecast');
    fs.rmSync(svgFile, { force: true });
    return { png, clockBox, width, height };
  }
  if (u.kind === 'news') {
    // Headlines and the picture are fetched together; neither failing stops the channel.
    const [headlines, picture] = await Promise.all([
      fetchHeadlines(u).catch((e) => { log.warn(`channel ${channel.number}: headlines: ${e.message}`); return []; }),
      nextBingPicture(channel.id),
    ]);
    const L = newsLayout(width, height);
    const tags = [...new Set(activeSources(u).map((s) => s.tag))];
    const card = newsCard({ width, height, credit: picture?.credit || '', nowPlaying, sources: tags, opaque: !picture });
    fs.writeFileSync(svgFile, card);
    if (picture) {
      await ffmpeg(['-i', picture.file, '-i', svgFile, '-filter_complex', `[0]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}[bg];[bg][1]overlay=0:0,format=bgr24`, '-frames:v', '1', '-update', '1', png], 'the news picture');
    } else {
      await ffmpeg(['-i', svgFile, '-frames:v', '1', '-pix_fmt', 'bgr24', '-update', '1', png], 'the news picture');
    }
    // The strip: one long row of headlines, kept with alpha so it blends onto the bar.
    let strip = tickerStrip(headlines, { height: L.ticker.h, windowWidth: L.ticker.w, scale: L.S });
    const stripSvg = path.join(dir, `${name}-strip.svg`);
    const stripFile = path.join(dir, `${name}-strip.bmp`);
    fs.writeFileSync(stripSvg, strip.svg);
    try {
      await ffmpeg(['-i', stripSvg, '-frames:v', '1', '-pix_fmt', 'bgra', '-update', '1', stripFile], 'the headlines');
    } catch (e) {
      // A headline the renderer chokes on must not take the channel down: run the bar empty this track.
      log.warn(`channel ${channel.number}: ${e.message}`);
      strip = tickerStrip([], { height: L.ticker.h, windowWidth: L.ticker.w, scale: L.S });
      fs.writeFileSync(stripSvg, strip.svg);
      await ffmpeg(['-i', stripSvg, '-frames:v', '1', '-pix_fmt', 'bgra', '-update', '1', stripFile], 'the headlines');
    }
    fs.rmSync(svgFile, { force: true });
    fs.rmSync(stripSvg, { force: true });
    return {
      png, clockBox: L.clockBox, width, height, audioGainDb: UTILITY_KINDS.news.musicGainDb,
      ticker: { file: stripFile, width: strip.width, contentWidth: strip.contentWidth, x: L.ticker.x, y: L.ticker.y, w: L.ticker.w, h: L.ticker.h, speed: L.speed },
      headlines: headlines.length,
    };
  }
  if (u.kind === 'aircraft') return renderAircraft(channel, u, { nowPlaying, dir, name, width, height, svgFile, png });
  if (u.kind === 'sports') return renderSports(channel, u, { nowPlaying, dir, name, width, height, svgFile, png });
  throw new Error(`Unknown utility ${u.kind}`);
}

/**
 * The sports channel's picture: every page of scorecards, side by side in one wide image that the playout
 * crops a page at a time (a page every SPORTS_PAGE_SECONDS). Redrawn every few minutes, and every minute while
 * a game is on, so live scores keep up (`refreshSeconds`).
 */
async function renderSports(channel, u, { nowPlaying, dir, name, width, height, svgFile, png }) {
  const zone = store.getSettings().timezone || config.timezone;
  let cards = [];
  let message = '';
  // Builds the team list the first time, and again once it's a month old; returns at once otherwise.
  ensureTeamIndex().catch(() => {});
  if (!Array.isArray(u.teams) && !indexStatus().ready) message = 'Finding the teams in every league… scores appear in a minute or two.';
  try {
    cards = await sportsCards(u);
  } catch (e) {
    log.warn(`channel ${channel.number}: scores: ${e.message}`);
  }
  if (!cards.length && !message && !selectedTeams(u).length && !Object.values(u.extras || {}).some(Boolean)) message = 'No teams picked yet: choose some on the Utilities page.';
  const pages = paginate(cards);
  const title = STATES[u.state] || '';
  const files = [];
  for (let i = 0; i < pages.length; i++) {
    fs.writeFileSync(svgFile, sportsPage(pages[i], { width, height, title, page: i + 1, pages: pages.length, nowPlaying, zone, message }));
    const out = i === 0 ? png : path.join(dir, `${name}-p${i + 1}.bmp`);
    await ffmpeg(['-i', svgFile, '-frames:v', '1', '-pix_fmt', 'bgr24', '-update', '1', out], 'the scores');
    files.push(out);
  }
  fs.rmSync(svgFile, { force: true });
  const live = cards.some((c) => c.live);
  const frame = { png, clockBox: sportsLayout(width, height).clockBox, width, height, audioGainDb: UTILITY_KINDS.sports.musicGainDb, refreshSeconds: live ? 60 : 180, cards: cards.length, live };
  if (files.length > 1) {
    // All the pages in one row; the playout shows one page-wide window of it at a time.
    const strip = path.join(dir, `${name}-pages.bmp`);
    await ffmpeg([...files.flatMap((f) => ['-i', f]), '-filter_complex', `hstack=inputs=${files.length}`, '-frames:v', '1', '-pix_fmt', 'bgr24', '-update', '1', strip], 'the score pages');
    for (const f of files.slice(1)) fs.rmSync(f, { force: true });
    frame.pages = { file: strip, count: files.length, seconds: SPORTS_PAGE_SECONDS };
  }
  return frame;
}

const airDir = () => path.join(config.dataDir, 'aircraft');
const MAP_WAIT_MS = 8000;
const airTurn = new Map(); // channel id -> how many songs it has drawn, for a new style with each
const airScenes = new Map(); // channel id -> what its pictures remember (see createScene)

/**
 * The plane radar's picture for a song: everything that stays put (`png`), and `overlay`, which draws the planes
 * for a given moment, once a second, for the playout to lay on top. The radar also gets its turning `beam`.
 * A tracker that isn't answering, or a map that won't download, is shown as such; neither stops the channel.
 */
async function renderAircraft(channel, u, { nowPlaying, dir, name, width, height, svgFile, png }) {
  const turn = airTurn.get(channel.id) || 0;
  airTurn.set(channel.id, turn + 1);
  const look = u.rotate ? AIR_LOOKS[(AIR_LOOKS.indexOf(u.look) + turn) % AIR_LOOKS.length] : u.look;
  const radar = look === 'radar';
  const view = air.makeView(look, u.center, u.range);
  const tracker = trackerFor(channel.id, u.url);
  const first = refreshTracker(tracker);
  const out = ['-frames:v', '1', '-pix_fmt', 'bgr24', '-update', '1', png];
  let beam = null;
  if (radar) {
    await drawSvg(air.radarStill({ width, height, view, nowPlaying, hideHome: u.hideHome }), svgFile, out, 'the radar');
    if (u.sweep) {
      try {
        const k = width / air.W;
        beam = { ...BEAM, file: await beamLoop(airDir()), width: Math.round((view.right * k) / 2) * 2, height: Math.round((air.BAR_Y * k) / 2) * 2 };
      } catch (e) { log.warn(`channel ${channel.number}: ${e.message}`); }
    }
  } else {
    let map = null;
    try {
      // A map service that hangs mustn't hold up a tune-in: the download goes on, and a later song gets the map.
      let timer;
      const late = new Promise((r, reject) => { timer = setTimeout(() => reject(new Error('the map is still downloading')), MAP_WAIT_MS); });
      map = await Promise.race([stitchedMap(look, air.tileView(view), { dir: airDir() }), late]).finally(() => clearTimeout(timer));
    } catch (e) { log.warn(`channel ${channel.number}: ${e.message}; showing the planes without it`); }
    const still = air.mapStill({ width, height, view, nowPlaying, credit: map ? mapCredit(look, u.center) : '', hideHome: u.hideHome });
    const under = map ? ['-i', map] : ['-f', 'lavfi', '-i', `color=c=0x0b1220:s=${width}x${height}`];
    await drawSvg(still, svgFile, ['-filter_complex', `[0]scale=${width}:${height}[bg];[bg][1]overlay=0:0`, ...out], 'the map', under);
  }
  // A tune-in starts with the planes and what they are, if the tracker is quick about it.
  const known = Promise.resolve(first).then(() => { for (const p of tracker.planes.values()) identify(tracker, p); return tracker.registry.settled(); });
  await Promise.race([known, new Promise((r) => setTimeout(r, 2000))]);
  if (!airScenes.has(channel.id)) airScenes.set(channel.id, air.createScene());
  const scene = airScenes.get(channel.id);
  const planesFile = path.join(dir, `${name}-planes.svg`);
  const draw = async (at) => {
    refreshTracker(tracker);
    const bmp = ['-frames:v', '1', '-pix_fmt', 'bgra', '-f', 'image2pipe', '-c:v', 'bmp', 'pipe:1'];
    const planes = [...tracker.planes.values()].map((p) => ({ ...p, ...identify(tracker, p) }));
    const paint = (list) => drawSvg(air.planesPicture(list, { width, height, view, cfg: u, scene, at, error: tracker.error }).svg, planesFile, bmp, 'the planes');
    try {
      return await paint(planes);
    } catch (e) {
      // Something a plane sent upset the drawing: better a moment without planes than no channel.
      log.warn(`channel ${channel.number}: ${e.message}`);
      return paint([]);
    }
  };
  const k = width / air.W;
  const c = air.CLOCK_BOX;
  return {
    png, width, height, clockBox: { x: Math.round(c.x * k), y: Math.round(c.y * k), w: Math.round(c.w * k), h: Math.round(c.h * k) },
    audioGainDb: UTILITY_KINDS.aircraft.musicGainDb, overlay: { fps: 1, draw }, beam,
  };
}

const pictureTurn = new Map(); // channel id -> index into Bing's list, so each track gets the next picture

/** The next Bing picture for a channel, or null when none is available (the card paints its own background). */
async function nextBingPicture(channelId) {
  let images = await bingImages();
  if (!images.length) images = keptBingImages();
  if (!images.length) return null;
  const i = (pictureTurn.get(channelId) || 0) % images.length;
  pictureTurn.set(channelId, i + 1);
  return images[i];
}

/** Make sure the music a utility channel needs is on its way (and, for the news, the pictures of the day). */
export function warmUtility(channel) {
  const u = utilityOf(channel);
  if (u?.music && knownSet(u.music)) ensureSet(u.music);
  if (u?.kind === 'news') bingImages().catch(() => {});
  if (u?.kind === 'sports') ensureTeamIndex().catch(() => {});
  if (u?.kind === 'aircraft' && u.center) {
    for (const look of u.rotate ? AIR_LOOKS : [u.look]) {
      if (look === 'radar') beamLoop(airDir()).catch(() => {});
      else stitchedMap(look, air.tileView(air.makeView(look, u.center, u.range)), { dir: airDir() }).catch((e) => log.warn(`plane radar: ${e.message}`));
    }
  }
}

export const _test = { HOUR };
