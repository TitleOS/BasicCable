import { store } from './db.js';
import { log } from './config.js';
import { fetchJson, cachedMeta, getMeta, search } from './metadata.js';
import { normalizeTitle, namesOtherTitle, namedAfter, yearRange, countriesOf, releaseOrigin, isOthersCountry, isLesserNamesake } from './titlematch.js';
import { broadcastId } from './seasons.js';
import { titledEpisodes, matchFile, isSameEpisode, whichNamesake } from './episodematch.js';

export const RESOLUTIONS = [2160, 1440, 1080, 720, 576, 480];

const UNCACHED = /\b(download|uncached|not cached)\b|⏳|⬇️|\[(?:rd|ad|pm|tb|dl|ed|oc|pp|pk)\s*download\]/i;
const CACHED = /\+\]|⚡|\bcached\b|\[(?:rd|ad|pm|tb|dl|ed|oc|pp|pk)\+\]/i;
const DOLBY_VISION = /\b(dv|dovi|dolby[ .-]?vision)\b/i;
// HDR10 and HDR10+ (a plain "HDR" tag is HDR10 in practice, and so is a Dolby Vision file with an HDR10 base layer).
const HDR10 = /\bhdr(?:10(?:\+|plus)?)?(?![a-z0-9])/i;
const HLG = /\bhlg\b/i;
// Theatre recordings and TV-synced audio: never worth airing.
const JUNK = /\b(cam|camrip|cam[ .-]rip|hdcam|hqcam|telesync|hdts|tsrip|hdtc|telecine|screener|dvdscr|pdvd|predvd|tv[ .-]?sync)\b/i;
const JUNK_CASED = /\b(TS|TC|SCR)\b/;

export function addonBase(url) {
  return url.trim().replace(/^stremio:\/\//i, 'https://').replace(/\/manifest\.json.*$/i, '').replace(/\/+$/, '');
}

function streamText(s) {
  return [s.name, s.title, s.description, s.behaviorHints?.filename].filter(Boolean).join(' ');
}

/**
 * Comet adds a "Comet Sync" entry per debrid account to every answer: a button for a person (opening its link
 * starts a library sync and plays a short clip), not a release.
 */
function isSyncButton(s) {
  return /\/debrid-sync\//i.test(s.url || '') || /^\s*(?:\[[^\]]*\]\s*)?comet sync\s*$/i.test(s.name || '');
}

/** Best-effort resolution detection from Stremio stream labels. */
export function parseResolution(text) {
  const t = text.toLowerCase();
  if (/\b(2160p?|4k|uhd)\b/.test(t)) return 2160;
  if (/\b1440p?\b|\b2k\b/.test(t)) return 1440;
  if (/\b1080[pi]?\b|\bfhd\b/.test(t)) return 1080;
  if (/\b720p?\b|\bhdrip\b/.test(t)) return 720;
  if (/\b576p?\b/.test(t)) return 576;
  if (/\b480p?\b|\bsd\b|\bdvdrip\b/.test(t)) return 480;
  return null;
}

/** Whole-word match for a blacklist entry, so "YTS" catches "[YTS.MX]" but not "nights". */
function wordMatcher(k) {
  const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s._-]+');
  return new RegExp(`(?:^|[^a-z0-9])${esc}(?![a-z0-9])`, 'i');
}

/** "hdr10" (HDR10/HDR10+/HDR), "dv" (Dolby Vision only), "hlg" or null (SDR or unlabelled). */
export function parseHdr(text) {
  if (HDR10.test(text)) return 'hdr10';
  if (DOLBY_VISION.test(text)) return 'dv';
  if (HLG.test(text)) return 'hlg';
  return null;
}

function parseSize(text) {
  const m = text.match(/(\d+(?:[.,]\d+)?)\s*(tb|gb|mb)\b/i);
  if (!m) return null;
  const n = parseFloat(m[1].replace(',', '.'));
  return n * { tb: 1024 ** 4, gb: 1024 ** 3, mb: 1024 ** 2 }[m[2].toLowerCase()];
}

/**
 * Resolution preference order for a channel: exact target first, then the next best.
 * fallback "lower": 1080 -> 720 -> 576 -> 480 -> 1440 -> 2160
 * fallback "higher": 1080 -> 1440 -> 2160 -> 720 -> 576 -> 480
 */
export function resolutionOrder(target, fallback = 'lower') {
  const lower = RESOLUTIONS.filter((r) => r < target);
  const higher = RESOLUTIONS.filter((r) => r > target).reverse();
  return fallback === 'higher' ? [target, ...higher, ...lower] : [target, ...lower, ...higher];
}

/**
 * How much a channel wants this HDR format, lower is better. "Prefer HDR" puts any HDR ahead of SDR (Dolby
 * Vision-only files don't count while the channel avoids them); "Prefer HDR10" puts HDR10/HDR10+ ahead of both.
 */
function hdrRank(hdr, opts, avoidDV) {
  const anyHdr = hdr === 'hdr10' || hdr === 'hlg' || (hdr === 'dv' && !avoidDV);
  if (opts.preferHdr10) return hdr === 'hdr10' ? 0 : opts.preferHdr && anyHdr ? 1 : 2;
  if (opts.preferHdr) return anyHdr ? 0 : 1;
  return 0;
}

/**
 * Rank playable debrid streams for a channel. Returns candidates best-first.
 * `prefer` lists words (e.g. "Superfan") that put a release ahead of everything else, resolution included;
 * among preferred releases the usual resolution rules still apply. `block` lists release words (e.g. "YIFY")
 * that are never used, on any channel. HDR preferences only reorder releases of the same resolution.
 * `own` is the title wanted (see ownTitle): releases that clearly name it go ahead of those that don't, at any
 * resolution, so "The Middleman" only airs as The Middle when nothing better plays. When a better-known show has the same
 * name, releases that are clearly ours go ahead of those that don't say, preferred words or not.
 */
export function rankStreams(streams, channel, prefer = [], block = [], own = null) {
  const order = resolutionOrder(channel.resolution || 1080, channel.fallback);
  const opts = channel.options || {};
  const exclude = (opts.excludeKeywords || []).map((k) => k.trim().toLowerCase()).filter(Boolean);
  const blocked = block.map((k) => String(k).trim()).filter(Boolean).map(wordMatcher);
  const avoidDV = opts.avoidDolbyVision !== false;
  const preferred = prefer.map((k) => String(k).trim().toLowerCase()).filter(Boolean);

  const named = own && namedAfter(streams, own, prefer);
  const sure = new Set(own && isLesserNamesake(own) ? streams.filter((s) => whichNamesake(s, own) === 'own') : []);
  const titleRank = (s) => (sure.size ? (sure.has(s) ? 0 : named.has(s) ? 1 : 2) : !named || named.has(s) ? 0 : 1);

  const out = [];
  streams.forEach((s, i) => {
    if (!s.url || !/^https?:\/\//i.test(s.url)) return; // torrents/usenet need a debrid-resolved link
    if (isSyncButton(s)) return;
    const text = streamText(s);
    if (UNCACHED.test(text)) return;
    if (JUNK.test(text) || JUNK_CASED.test(text)) return;
    const lower = text.toLowerCase();
    if (exclude.some((k) => lower.includes(k))) return;
    if (blocked.some((re) => re.test(text))) return;
    const isPreferred = preferred.some((k) => lower.includes(k)) && (!sure.size || sure.has(s));
    const resolution = parseResolution(text);
    const rank = resolution ? order.indexOf(resolution) : order.length;
    const hdr = parseHdr(text);
    const dv = hdr === 'dv';
    out.push({
      stream: s,
      url: s.url,
      headers: s.behaviorHints?.proxyHeaders?.request || null,
      label: text.replace(/\s+/g, ' ').trim(),
      resolution,
      size: parseSize(text),
      cached: CACHED.test(text),
      addon: s._addon,
      preferred: isPreferred,
      hdr,
      score: [isPreferred ? 0 : 1, titleRank(s), rank, hdrRank(hdr, opts, avoidDV), avoidDV && dv ? 1 : 0, CACHED.test(text) ? 0 : 1, i],
    });
  });
  out.sort((a, b) => {
    for (let k = 0; k < a.score.length; k++) if (a.score[k] !== b.score[k]) return a.score[k] - b.score[k];
    return 0;
  });
  return out;
}

// Addons report trouble (rate limits, debrid errors) as a lone "stream" with no link, just a message.
const NOTICE = /\b(error|rate.?limit\w*|too many requests|limit (?:reached|exceeded)|unavailable|invalid|expired|failed|try again|blocked)\b|⚠️|❌|🚫/i;

/** True when an addon's answer is only a notice: one or two entries, none of them a usable link. */
export function isNoticeOnly(streams) {
  return streams.length > 0 && streams.length <= 2 && streams.every((s) => !s.url || NOTICE.test(streamText(s)));
}

// An addon that answers "too many requests" (HTTP 429) isn't asked again for a while, longer each time it still
// refuses: asking on would only keep the block going. By host, since the limit is on this server's address: two
// entries for one addon (one per debrid account) share it.
const REST_MS = 15 * 60 * 1000;
const MAX_REST_MS = 2 * 3600 * 1000;
const refusals = new Map(); // host -> { times, since, until }

/** Ask an addon, resting or not, and keep track of whether it refuses requests. */
export async function askAddon(url, opts) {
  const { host } = new URL(url);
  const asked = Date.now();
  try {
    const data = await fetchJson(url, opts);
    const r = refusals.get(host);
    if (r && asked >= r.since) { // not an answer to something asked before it began refusing
      refusals.delete(host);
      log.info(`${host} takes requests again`);
    }
    return data;
  } catch (e) {
    const now = Date.now();
    const r = refusals.get(host);
    // Several lookups refused at the same moment count once.
    if (e.status === 429 && !(r?.until > now)) {
      const times = (r?.times || 0) + 1;
      const rest = Math.min(MAX_REST_MS, REST_MS * 2 ** (times - 1));
      refusals.set(host, { times, since: now, until: now + rest });
      log.warn(`${host} refuses requests (HTTP 429, too many); not asking it for ${rest / 60000} minutes`);
    }
    throw e;
  }
}

async function fetchStreams(addonUrl, type, id) {
  const base = addonBase(addonUrl);
  const { host } = new URL(base);
  const left = (refusals.get(host)?.until ?? 0) - Date.now();
  if (left > 0) {
    throw Object.assign(new Error(`${host} refused requests (too many); asking it again in ${Math.ceil(left / 60000)} min`), { resting: true });
  }
  const data = await askAddon(`${base}/stream/${type}/${encodeURIComponent(id)}.json`, { timeoutMs: 25000 });
  const streams = (data.streams || []).filter((s) => !isSyncButton(s));
  if (isNoticeOnly(streams)) throw new Error(`answered with a notice: ${streamText(streams[0]).replace(/\s+/g, ' ').slice(0, 120)}`);
  return streams.map((s) => ({ ...s, _addon: base.replace(/^(https?:\/\/[^/]+).*/, '$1') }));
}

// Every title the server plays, by normalized name, so a release naming a different one can be spotted.
let known = null;
const KNOWN_MS = 10 * 60 * 1000;

function knownTitles() {
  if (known && Date.now() - known.at < KNOWN_MS) return known.map;
  const map = new Map();
  const shows = new Set();
  const rows = store.all(`SELECT meta_id AS id, title, type FROM epg GROUP BY meta_id
    UNION SELECT meta_id, title, type FROM history GROUP BY meta_id
    UNION SELECT ref, name, kind FROM sources WHERE kind IN ('series', 'movie')`);
  for (const r of rows) {
    const name = normalizeTitle(r.title || '');
    if (!name) continue;
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(r.id);
    if (r.type === 'series') shows.add(r.id);
  }
  known = { at: Date.now(), map, shows };
  return map;
}

/** Names and years of the title a guide item belongs to (metadata from cache only; no lookups here). */
function ownTitle(item) {
  const id = item.meta_id || String(item.video_id).split(':')[0];
  const meta = cachedMeta(item.type, id);
  const names = [...new Set([item.title, meta?.name].filter(Boolean).map(normalizeTitle).filter(Boolean))];
  return { id, type: item.type, names, years: yearRange(meta?.releaseInfo) };
}

// What releases add to a cartoon's name to tell it from the films or a live-action show.
const ANIMATED = ['the animated series', 'animated series', 'tas'];

/**
 * More names for a show, when releases call it by them: X-Men (1992) is mostly released as "X-Men The Animated
 * Series". Not when the catalog has another show by that full name, as with Star Trek or Spider-Man.
 */
export async function animatedNames(own, streams, find = search) {
  if (own.type !== 'series') return [];
  const more = own.names.flatMap((n) => ANIMATED.map((a) => `${n} ${a}`));
  if (!namedAfter(streams, { ...own, names: more }).size) return [];
  for (const name of own.names) {
    const full = `${name} ${ANIMATED[0]}`;
    const shows = await find(full, ['series']);
    if (!shows.length) return []; // the catalog didn't answer, so we can't tell
    if (shows.some((s) => s.id !== own.id && normalizeTitle(s.name || '') === full)) return [];
  }
  return more;
}

const MAX_NAMESAKES = 4;
const NAMESAKES_MS = 10 * 1000; // a slow catalog doesn't hold up a channel for longer than this

/**
 * Other shows with this very name, to tell their releases from ours: those the server plays, and, when some release
 * gives a country or a year that isn't ours, those in the catalog. Adds to `own` what whichNamesake needs.
 */
export async function addNamesakes(own, streams, item, { find = search, meta = getMeta } = {}) {
  if (own.type !== 'series') return;
  const inTime = (promise, instead) => {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r(instead()), NAMESAKES_MS); });
    return Promise.race([promise.catch(instead), late]).finally(() => clearTimeout(timer));
  };
  const titles = knownTitles();
  const ids = new Set(own.names.flatMap((n) => [...(titles.get(n) || [])]).filter((id) => known.shows.has(id)));
  const elsewhere = streams.some((s) => {
    const { country, year } = releaseOrigin(s, own);
    return country || (year && own.years && (year < own.years[0] - 1 || year > own.years[1] + 1));
  });
  if (elsewhere) {
    const found = await Promise.all(own.names.map((n) => inTime(find(n, ['series']), () => [])));
    for (const s of found.flat()) if (own.names.includes(normalizeTitle(s.name || ''))) ids.add(s.id);
  }
  ids.delete(own.id);
  if (!ids.size) return;

  const about = async (id) => {
    const m = await inTime(meta('series', id, { withCountry: true }), () => cachedMeta('series', id));
    return m && { id, years: yearRange(m.releaseInfo), countries: countriesOf(m.country), popularity: m.popularity ?? null, episodes: titledEpisodes(m.videos) };
  };
  const [self, ...others] = await Promise.all([own.id, ...[...ids].slice(0, MAX_NAMESAKES)].map(about));
  own.others = others.filter(Boolean);
  own.countries = self?.countries || [];
  own.popularity = self?.popularity ?? null;
  own.episodes = self?.episodes || [];
  own.episode = own.episodes.find((e) => e.id === item.video_id) || null;
  own.years ||= self?.years || null;
  if (own.countries.length) own.tags = new Set(own.countries.filter((c) => !isOthersCountry(c, own)));
}

const MAX_HOPS = 3; // other episode numbers tried when a release counts differently

/**
 * Drop files that name another episode of the show, and look for the right one under the number its release
 * gives it: a file named after episode 1 where 2 was asked for is one behind, so ask for 3. That lookup is only
 * made when the release that would have been picked is one of them. `rank` is rankStreams for this channel.
 * Returns { streams, wrong, moved, failed }: what to use, how many were dropped, how many were found under
 * another number, and whether a lookup failed.
 */
async function checkEpisode(streams, item, addons, rank) {
  const same = { streams, wrong: 0, moved: 0, failed: false };
  if (item.type !== 'series') return same;
  const id = item.meta_id || String(item.video_id).split(':')[0];
  const episodes = titledEpisodes(cachedMeta('series', id)?.videos);
  const own = episodes.find((e) => e.id === item.video_id);
  if (!own) return same;

  const named = new Map(streams.map((s) => [s, matchFile(s, own, episodes)]));
  const is = (s, match) => named.get(s).match === match;
  let wrong = streams.filter((s) => is(s, 'other'));
  if (!wrong.length) return same;
  let kept = streams.filter((s) => !is(s, 'other'));
  const out = { streams: kept, wrong: wrong.length, moved: 0, failed: false };
  const first = rank(streams)[0];
  if (!first || !is(first.stream, 'other')) return out;

  const moved = [];
  const tried = new Set([own.episode]);
  let at = own.episode;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const lead = rank(wrong)[0];
    if (!lead || (first.preferred && !lead.preferred)) break;
    const names = matchFile(lead.stream, own, episodes).episode;
    at += own.episode - names.episode;
    if (names.season !== own.season || at < 1 || tried.has(at)) break;
    tried.add(at);
    const answers = await Promise.allSettled(addons.map((a) => fetchStreams(a, item.type, `${id}:${own.season}:${at}`)));
    out.failed ||= answers.some((r) => r.status === 'rejected');
    const there = answers.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    const right = there.filter((s) => isSameEpisode(matchFile(s, own, episodes), own));
    moved.push(...right);
    if (rank(right).some((c) => c.preferred || !first.preferred)) break;
    wrong = there.filter((s) => matchFile(s, own, episodes).match === 'other');
  }

  // A release without a title in its name can't be trusted where its kind counts differently: the preferred ones,
  // or all of them when most of those with a title do. Kept only if there's nothing better.
  const mostWrong = moved.length > 0 && out.wrong > streams.filter((s) => is(s, 'own')).length;
  const untitled = new Set(rank(kept).filter((c) => (mostWrong || (first.preferred && c.preferred)) && is(c.stream, 'unknown')).map((c) => c.stream));
  const sure = kept.filter((s) => !untitled.has(s));
  if (rank([...moved, ...sure]).length) kept = sure;
  // The files found elsewhere first: among equals, the addon's order decides.
  return { ...out, streams: [...moved, ...kept], moved: moved.length };
}

const cache = new Map(); // `${channelId}|${video_id}` -> { at, candidates }
const CACHE_MS = 2 * 3600 * 1000;

/** Ask every configured stream addon for this item and return ranked candidates. */
export async function findStreams(item, channel, { fresh = false } = {}) {
  const key = `${channel.id}|${channel.resolution}|${item.video_id}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.candidates;

  const addons = store.getSettings().streamAddons || [];
  if (!addons.length) throw new Error('No stream addons configured. Add your debrid-enabled addon URL in Settings.');
  // A season numbered by year is asked for under its broadcast season and episode, which is how releases
  // are named; if that finds nothing, under the year as well.
  const alt = await broadcastId(item).catch((e) => { log.warn(`broadcast numbering for ${item.video_id}: ${e.message}`); return null; });
  let results = await Promise.allSettled(addons.map((a) => fetchStreams(a, item.type, alt || item.video_id)));
  if (alt && !results.some((r) => r.status === 'fulfilled' && r.value.length)) {
    results = await Promise.allSettled(addons.map((a) => fetchStreams(a, item.type, item.video_id)));
  }
  // If no addon answered at all, that's an outage, not "nothing available": don't cache it, and let
  // callers retry instead of skipping the episode.
  if (results.every((r) => r.status === 'rejected')) {
    throw new Error(`No stream addon answered for ${item.video_id}: ${results[0].reason?.message || 'unknown error'}`);
  }
  let streams = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') streams.push(...r.value);
    else log[r.reason?.resting ? 'debug' : 'warn'](`stream addon #${i + 1} failed for ${item.video_id}: ${r.reason?.message}`);
  });
  // Addons sometimes answer with a sibling title's files (The Clone Wars for the 2003 Clone Wars).
  let otherTitle = 0;
  const own = item.title ? ownTitle(item) : null;
  if (own) {
    const titles = knownTitles();
    for (let i = streams.length - 1; i >= 0; i--) {
      if (namesOtherTitle(streams[i], own, titles)) { streams.splice(i, 1); otherTitle++; }
    }
    // And with the files of every show that has the same name (the American The Office for the Australian one).
    await addNamesakes(own, streams, item);
    if (own.others?.length) {
      const ours = streams.filter((s) => whichNamesake(s, own) !== 'other');
      otherTitle += streams.length - ours.length;
      streams = ours;
    }
    own.names.push(...await animatedNames(own, streams));
  }
  const settings = store.getSettings();
  const rank = (list) => rankStreams(list, channel, settings.preferKeywords || [], settings.blockKeywords || [], own);
  const found = streams.length + otherTitle;
  // Releases don't always number episodes as the guide does (The Office "Superfan" season 5). A season numbered
  // by year was already matched by title.
  const checked = alt ? { streams, wrong: 0, moved: 0, failed: false } : await checkEpisode(streams, item, addons, rank);
  streams = checked.streams;
  const candidates = rank(streams).filter((c) => !(forgotten.get(`${key}|${c.url}`) > Date.now()));
  const failed = results.filter((r) => r.status === 'rejected').length;
  log.info(`streams for ${item.video_id}${alt ? ` (asked as ${alt.split(':').slice(1).join(':')})` : ''}: ${found} found, ${candidates.length} playable` +
    (otherTitle ? `, ${otherTitle} for another title` : '') +
    (checked.wrong ? `, ${checked.wrong} of another episode` : '') +
    (checked.moved ? `, ${checked.moved} found under another number` : '') +
    (candidates[0] ? `, best ${candidates[0].resolution || '?'}p` : '') + (failed ? ` (${failed} addon${failed > 1 ? 's' : ''} failed)` : ''));
  // An addon down and nothing usable from the rest is an outage, not "this title can't be played": retry later
  // rather than skip it. (One rate-limited addon once got a whole 4K movie channel marked unplayable.)
  if (failed && !candidates.length) {
    const e = new Error(`${failed} of ${addons.length} stream addons failed for ${item.video_id} and the rest had nothing playable; trying again later`);
    e.othersMayPlay = true; // some addons do answer: another program may well play right now
    throw e;
  }
  if (checked.failed && !candidates.length) {
    throw new Error(`Looking up ${item.video_id} under its release's own number failed; trying again later`);
  }
  // A partial answer isn't kept for long: the addon that failed may have had the best release.
  if (!failed && !checked.failed) cache.set(key, { at: Date.now(), candidates });
  return candidates;
}

/** Channel or ranking settings changed: rank again next time. */
export function clearStreams(channelId = null) {
  for (const map of [cache, forgotten]) {
    for (const key of map.keys()) if (channelId == null || key.startsWith(`${channelId}|`)) map.delete(key);
  }
}

/** The resolution tier of a probed video track: 1920x800 and 1440x1080 are both 1080p. Null without one. */
export function probedResolution(video) {
  const w = Math.max(Number(video?.width) || 0, (Number(video?.height) || 0) * 16 / 9);
  if (!w) return null;
  return w >= 3200 ? 2160 : w >= 2200 ? 1440 : w >= 1600 ? 1080 : w >= 1100 ? 720 : w >= 900 ? 576 : 480;
}

/**
 * A release turned out to be another resolution than its name says ("Disney 4K to 1080-FHD" is 1080p): rank it
 * as what it is, behind correctly named releases of the same rank, here and in the cached list for this item. Returns the candidates in their new order.
 */
export function reclassify(item, channel, cand, resolution, candidates) {
  const order = resolutionOrder(channel.resolution || 1080, channel.fallback);
  cand.resolution = resolution;
  cand.score = [...cand.score];
  cand.score[2] = order.indexOf(resolution);
  // Its name was wrong: among equals, releases that describe themselves correctly go first.
  cand.score[6] = 1e6 + cand.score[6];
  const byScore = (a, b) => {
    for (let k = 0; k < a.score.length; k++) if (a.score[k] !== b.score[k]) return a.score[k] - b.score[k];
    return 0;
  };
  const hit = cache.get(`${channel.id}|${channel.resolution}|${item.video_id}`);
  hit?.candidates.sort(byScore);
  return [...candidates].sort(byScore);
}

const forgotten = new Map(); // `${cache key}|${url}` -> until when that release is left out
const FORGET_MS = 30 * 60 * 1000;

/** A release would not open or play: leave it out for a while, also when the addons are asked again. */
export function forgetStream(item, channel, url) {
  const now = Date.now();
  for (const [k, until] of forgotten) if (until <= now) forgotten.delete(k);
  forgotten.set(`${channel.id}|${channel.resolution}|${item.video_id}|${url}`, now + FORGET_MS);
  const key = `${channel.id}|${channel.resolution}|${item.video_id}`;
  const hit = cache.get(key);
  if (hit) hit.candidates = hit.candidates.filter((c) => c.url !== url);
}
