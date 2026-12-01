import { store } from './db.js';

/**
 * What the guide has learned about the files it plays: each episode's (or movie's) real length, and the
 * episodes a file holds when one file is several ("S07E25E26"). Kept per resolution, as the stream picker
 * picks per resolution, and overwritten on every check because releases change.
 */

/** The file name a stream addon gave for a release (Torrentio sends it), or null. */
export function fileNameOf(cand) {
  const name = cand?.stream?.behaviorHints?.filename;
  return typeof name === 'string' && name ? name : null;
}

/**
 * Season and episode numbers in a file name: "S04E19E20", "S04E19-E20", "S04E19-20-21", "(S07E25E26)".
 * Only consecutive numbers count, so "S01E05-720p" is episode 5 alone. Null when there's no SxxEyy.
 */
export function fileEpisodes(name) {
  const m = /(?:^|[^a-z0-9])s(\d{1,2})[ .]?e(\d{1,3})((?:(?:-e?|\+e?|&e?|e)\d{1,3}(?!\d))*)/i.exec(String(name || ''));
  if (!m) return null;
  const episodes = [Number(m[2])];
  for (const n of (m[3].match(/\d{1,3}/g) || []).map(Number)) {
    if (n !== episodes[episodes.length - 1] + 1) break;
    episodes.push(n);
  }
  return { season: Number(m[1]), episodes };
}

/**
 * The episodes (video ids, in airing order) a file holds when it is several in one and includes `item`'s
 * own episode; null for a file of one episode. Clamped to the episodes the show's list has: a release
 * numbered "S04E19-20-21" on a DVD's count holds Battlestar Galactica's 19 and 20 as Cinemeta lists them.
 */
export function coveredEpisodes(item, name, episodes) {
  const f = fileEpisodes(name);
  if (!f || f.episodes.length < 2 || f.season !== item.season || !f.episodes.includes(item.episode)) return null;
  const ids = (episodes || []).filter((e) => e.season === f.season && f.episodes.includes(e.episode)).map((e) => e.id);
  return ids.length > 1 && ids.includes(item.video_id) ? ids : null;
}

const parse = (row) => ({ seconds: row.seconds, covers: row.covers ? JSON.parse(row.covers) : null, resolution: row.resolution });

/** What's known about one video's file: { seconds, covers }, preferring the channel's resolution. */
export function fileFact(videoId, resolution) {
  const row = store.get('SELECT * FROM file_lengths WHERE video_id = ? ORDER BY (resolution = ?) DESC, updated_at DESC LIMIT 1',
    videoId, Number(resolution) || 0);
  return row ? parse(row) : null;
}

/** Everything known about a title's files: video id -> { seconds, covers }, preferring the channel's resolution. */
export function fileFacts(metaId, resolution) {
  const out = new Map();
  const rows = store.all('SELECT * FROM file_lengths WHERE meta_id = ? ORDER BY (resolution = ?) DESC, updated_at DESC', metaId, Number(resolution) || 0);
  for (const row of rows) if (!out.has(row.video_id)) out.set(row.video_id, parse(row));
  return out;
}

/**
 * A show's usual episode length in seconds: the median of its single-episode files, once three are known.
 * Null until then (Cinemeta's runtime is used).
 */
export function typicalSeconds(facts) {
  const s = [...facts.values()].filter((f) => !f.covers).map((f) => f.seconds).sort((a, b) => a - b);
  if (s.length < 3) return null;
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Remember a file: its length for `videoId` and, for a file of several episodes, for each of them (it is the
 * same file whichever is asked for), with the list of what it holds.
 */
export function recordFile({ videoId, metaId, resolution, seconds, covers = null }) {
  const up = store.db.prepare(`INSERT INTO file_lengths(video_id, resolution, meta_id, seconds, covers, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_id, resolution) DO UPDATE SET meta_id = excluded.meta_id, seconds = excluded.seconds, covers = excluded.covers, updated_at = excluded.updated_at`);
  const res = Number(resolution) || 0;
  const json = covers ? JSON.stringify(covers) : null;
  store.tx(() => {
    for (const id of covers || [videoId]) up.run(id, res, metaId, seconds, json, Date.now());
  });
}
