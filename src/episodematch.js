// Does a file hold the episode its number promises? Releases don't always count episodes the way the guide does:
// The Office "Superfan" files split "Weight Loss" in two, so their S05E02 is "Weight Loss Part 2" while the guide's
// is "Business Ethics". Many file names carry the episode's title, and that settles which episode it is.

import { normalizeTitle, RELEASE_TAG, releaseOrigin, isOthersCountry } from './titlematch.js';
import { fileEpisodes } from './lengths.js';

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|mov|wmv)$/i;
// The episode number in a file name; its title, if any, follows: "S05E02", "S07E25E26", "5x13", "Episode 13", "E02",
// or "503 - " at the very start.
const NUMBER = /^\d{3,4}(?=\s*-\s)|(?:^|[^a-z0-9])(?:s\d{1,2}[ ._-]{0,3}e\d{1,3}(?:[ ._-]{0,3}e\d{1,3}|-\d{1,3})*|\d{1,2}x\d{2,3}|(?:episode|ep|e)[ ._-]?\d{1,3})(?![a-z0-9])/i;
// Words that can directly follow an episode's title, besides the usual quality tags.
const TAG = /^(?:extended|superfan|uncut|unrated|internal|remastered|amzn|nf|dsnp|hulu|pcok|hmax|atvp|pmtp|hdr\d*|dv|sdr|ddp?\d*|aac\d*|ac3|eac3|dts|opus|flac|av1|(?:8|10)bit|ita|eng|rus|fre|ger|spa|19\d{2}|20\d{2})$/i;
const isTag = (w) => RELEASE_TAG.test(w) || TAG.test(w);
// Titles that say no more than a number, or nothing yet.
const GENERIC = /^(?:(?:episode|chapter|part|day|week|volume) \w+|tba|tbd|untitled)$/;

const PART_WORDS = { one: 1, two: 2, three: 3, four: 4, i: 1, ii: 2, iii: 3, iv: 4 };
const partNumber = (w) => (/^\d{1,2}$/.test(w || '') ? Number(w) : PART_WORDS[String(w || '').toLowerCase()] ?? null);

/** "Lecture Circuit (2)", "Fun Run, Part 2" -> { base: 'lecture circuit', part: 2 }; part is null without one. */
export function titleParts(title) {
  const t = String(title || '');
  const m = /^(.*?)[\s,:-]*(?:\((\d{1,2})\)|\(?\b(?:part|pt)\b\.?\s*(\d{1,2}|one|two|three|four|i{1,3}|iv)\)?)\s*$/i.exec(t);
  const base = m ? normalizeTitle(m[1]) : '';
  return base ? { base, part: partNumber(m[2] || m[3]) } : { base: normalizeTitle(t), part: null };
}

/** The name of a stream's file: what the addon says it is, or the line of its description that names one. */
function streamFileName(stream) {
  const hint = stream.behaviorHints?.filename;
  if (typeof hint === 'string' && hint) return hint;
  const line = [stream.title, stream.description].filter(Boolean).join('\n').split('\n').map((l) => l.trim()).find((l) => VIDEO_EXT.test(l));
  return line ? line.split('/').pop() : null;
}

/** A show's episodes with their titles ready to compare: [{ id, season, episode, base, part }]. */
export function titledEpisodes(videos) {
  return (videos || []).filter((v) => v.season > 0 && Number.isFinite(v.episode))
    .map((v) => ({ id: v.id, season: v.season, episode: v.episode, ...titleParts(v.title) }));
}

/**
 * Compare a stream's file name with the episode wanted. `own` is that episode and `episodes` the show's list,
 * both from titledEpisodes().
 * - { match: 'own' }: it carries this episode's title (and part, when both number their parts).
 * - { match: 'other', episode }: it carries another episode's title, and not this one's.
 * - { match: 'unknown' }: no title, or one we can't place. Most releases; their number is taken at its word.
 */
export function matchFile(stream, own, episodes) {
  const unknown = { match: 'unknown' };
  const name = streamFileName(stream)?.replace(VIDEO_EXT, '');
  const num = name && NUMBER.exec(name);
  if (!num || !own.base) return unknown;
  // One file of several episodes, ours among them, may be named after the first.
  const held = fileEpisodes(name);
  if (held && held.episodes.length > 1 && held.season === own.season && held.episodes.includes(own.episode)) return unknown;
  const words = normalizeTitle(name.slice(num.index + num[0].length)).split(' ').filter(Boolean);

  // The longest episode title the text opens with, followed by a part number, a release tag or nothing.
  let best = null;
  for (const e of episodes) {
    const t = e.base.split(' ');
    if (e.base.length < 3 || GENERIC.test(e.base) || t.every(isTag) || (best && t.length <= best.words)) continue;
    if (!t.every((w, i) => w === words[i])) continue;
    let i = t.length;
    let part = null;
    if (/^(?:part|pt)$/.test(words[i] || '') && partNumber(words[i + 1])) { part = partNumber(words[i + 1]); i += 2; }
    else if (/^[1-9]$/.test(words[i] || '')) { part = Number(words[i]); i += 1; }
    if (i < words.length && !isTag(words[i])) continue;
    best = { base: e.base, part, words: t.length };
  }
  if (best?.base === own.base) {
    if (own.part == null || best.part == null || own.part === best.part) return { match: 'own', part: best.part };
  } else if (!best || ` ${words.join(' ')} `.includes(` ${own.base} `) || own.base.startsWith(`${best.base} `)) {
    return unknown; // both titles in the name, or ours merely starts the same ("Treehouse of Horror II")
  }
  const named = episodes.filter((e) => e.base === best.base);
  const episode = named.find((e) => e.part != null && e.part === best.part) || named[0];
  return episode.id === own.id ? unknown : { match: 'other', episode };
}

/** A file found under another number is only used when it names this very episode, and not a later part of it. */
export const isSameEpisode = (m, own) => m.match === 'own' && (own.part ?? 1) === (m.part ?? (own.part == null ? 1 : null));

/** The episode of this list that a stream's file name carries the title of, or null. */
function episodeNamed(stream, episodes) {
  return matchFile(stream, { base: '\0' }, episodes).episode || null;
}

/**
 * Several shows can share a name (The Office: American, British, Australian), and an addon may answer for one with
 * the files of all. Which one is this stream's? 'own', 'other', or 'unknown' when nothing in its names tells.
 * own: { names, years, countries, season, episode, episodes, others }: the title (see ownTitle), the episode wanted
 * and the show's list, both from titledEpisodes() (episode null if it isn't listed), and the shows sharing its name:
 * [{ years, countries, episodes }].
 */
export function whichNamesake(stream, own) {
  const { country, year } = releaseOrigin(stream, own);
  const foreign = !!country && isOthersCountry(country, own);
  const theirs = own.others.some((o) => {
    const e = episodeNamed(stream, o.episodes);
    return e && (own.episode == null || e.season === own.episode.season);
  });
  // Our episode's title settles it, unless another show has one called the same.
  const ours = !!own.episode && matchFile(stream, own.episode, own.episodes).match === 'own';
  if (ours && !theirs) return 'own';
  if (foreign) return 'other';
  if (country && own.countries?.includes(country)) return 'own';
  const within = (years) => !!years && year >= years[0] - 1 && year <= years[1] + 1;
  if (year != null) {
    const other = own.others.some((o) => within(o.years));
    if (year === own.years?.[0] || (within(own.years) && !other)) return 'own';
    if (!within(own.years) && other) return 'other';
  }
  // A title only the other show has. Not when we don't know what ours is called ("Episode 1").
  if (theirs && !ours && own.episode && !GENERIC.test(own.episode.base) && !/^episode\b/.test(own.episode.base)) return 'other';
  return ours ? 'own' : 'unknown';
}
