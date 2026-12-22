// Is a release really the title we asked for? Stream addons sometimes answer one show's id with a sibling
// show's files (Comet hands out "Star.Wars.The.Clone.Wars.S01E05" for the 2003 "Star Wars: Clone Wars"). We
// read the title off the release name and drop it when it names another title the server knows about.

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|mov|wmv)$/i;
// Where the title part of a release name ends: episode numbers, quality and source tags.
const STOP = /^(?:s\d{1,2}(?:e\d{1,3})*|\d{1,2}x\d{2,3}|seasons?|complete|episodes?|\d{3,4}[pi]|4k|uhd|bluray|bdrip|brrip|hdrip|webrip|webdl|web|hdtv|dvdrip|dvd|remux|[xh]26[45]|hevc|avc|proper|repack|multi|dual)$/i;
/** A word that is a quality or source tag, not part of a title. */
export const RELEASE_TAG = STOP;
const YEAR = /^(19\d{2}|20\d{2})$/;

/** Lower case, no accents or punctuation, "&" as "and", no leading "the". */
export function normalizeTitle(s) {
  return String(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/^the /, '');
}

/** The title (and year, when it carries one) at the start of a release or file name, or null. */
export function parseReleaseTitle(text) {
  const clean = String(text).trim().replace(VIDEO_EXT, '')
    .replace(/^[^\p{L}\p{N}([]+/u, '') // Comet's "📄 " and the like
    .replace(/^(?:\[[^\]]*\]\s*)+/, '') // leading [group] tags
    .replace(/[._-]+/g, ' ');
  const kept = [];
  let year = null;
  for (const tok of clean.split(/\s+/).filter(Boolean)) {
    if (/^[([]/.test(tok)) {
      const y = tok.match(/^[([]\s*(19\d{2}|20\d{2})/);
      if (y) year = Number(y[1]);
      break;
    }
    if (STOP.test(tok)) break;
    kept.push(tok);
  }
  // "Heat 1995 1080p": a year right before the tags is the release year, not part of the name ("1917" alone is).
  if (year == null && kept.length > 1 && YEAR.test(kept[kept.length - 1])) year = Number(kept.pop());
  const name = normalizeTitle(kept.join(' '));
  return name ? { name, year } : null;
}

/** The names to judge a stream by, best first: its file name when it has one, then lines that name a file, then the torrent name. */
function releaseNames(stream) {
  const lines = [stream.title, stream.description].filter(Boolean).join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  return [stream.behaviorHints?.filename, ...lines.filter((l) => VIDEO_EXT.test(l)), lines[0]].filter(Boolean);
}

/** The title a stream's release names, from the first of its names that has one. */
export function streamReleaseTitle(stream) {
  for (const text of releaseNames(stream)) {
    const t = parseReleaseTitle(text);
    if (t) return t;
  }
  return null;
}

/** "2003–2005" -> [2003, 2005]; "2023–" -> [2023, this year]; "1995" -> [1995, 1995]. */
export function yearRange(releaseInfo) {
  const m = String(releaseInfo || '').match(/(\d{4})(?:\s*[–-]\s*(\d{4})?)?/);
  if (!m) return null;
  const start = Number(m[1]);
  const open = m[0].length > 4 && !m[2];
  return [start, m[2] ? Number(m[2]) : open ? new Date().getFullYear() : start];
}

/**
 * True when a stream's release names another known title rather than this one.
 * own: { id, names: [normalized names], years: [start, end] | null }
 * known: Map(normalized name -> Set of title ids) of every title the server plays.
 */
export function namesOtherTitle(stream, own, known) {
  const rt = streamReleaseTitle(stream);
  if (!rt) return false;
  const ids = known.get(rt.name);
  const elsewhere = !!ids && [...ids].some((id) => id !== own.id);
  if (own.names.includes(rt.name)) {
    // Same name as ours. A namesake ("Doctor Who" 2005 and 2023) can still be told apart by the year.
    if (!elsewhere || rt.year == null || !own.years) return false;
    return rt.year < own.years[0] - 1 || rt.year > own.years[1];
  }
  return elsewhere;
}

// Countries that releases add to a name several shows share ("The.Office.AU", "Ghosts (UK)"), by the catalog's name.
// Not the ones that are as likely to say which language a release is dubbed in ("PL", "FR").
const COUNTRIES = {
  'united states': 'US', us: 'US', usa: 'US', 'united kingdom': 'UK', uk: 'UK', australia: 'AU', au: 'AU', aus: 'AU',
  'new zealand': 'NZ', nz: 'NZ', canada: 'CA', india: 'IN', ireland: 'IE',
};
const countryOf = (word) => (Object.hasOwn(COUNTRIES, word) ? COUNTRIES[word] : null);

/** "United States, Australia" -> ['US', 'AU']; a country without a tag of its own keeps its name. */
export function countriesOf(text) {
  return [...new Set(String(text || '').split(',').map(normalizeTitle).filter(Boolean).map((c) => countryOf(c) || c))];
}

// Words that may follow a title without making it another one: editions of the same thing. (Countries: see sameTitle.)
const SAME_TITLE = /^(?:extended|uncut|unrated|uncensored|directors|theatrical|final|special|collectors|anniversary|edition|cut|version|remastered|restored|imax|hdr|sdr|hd)$/;
const EPISODE_TAG = /^(?:s\d|\d{1,2}x\d|season|episode)/;

/** How many of `words` spell out `name`, spacing aside ("stargate sg1" is "stargate sg 1"); 0 when they don't. */
function wordsOfTitle(words, name) {
  const want = name.replace(/ /g, '');
  let got = '';
  for (let i = 0; i < words.length && got.length < want.length; i++) {
    got += words[i];
    if (got === want) return i + 1;
  }
  return 0;
}

/** The words of a release name, brackets included only when they hold a year or a country. */
function releaseWords(text) {
  return normalizeTitle(String(text).trim().replace(VIDEO_EXT, '')
    .replace(/^[^\p{L}\p{N}([]+/u, '')
    .replace(/^(?:\[[^\]]*\]\s*)+/, '')
    .replace(/^www\.\S+[\s-]*/i, '') // "www.site.org - Title"
    // Brackets after the title hold its year or country, or another name for it.
    .replace(/[([]([^)\]]*)[)\]]/g, (_, t) => (/^\s*(?:19|20)\d{2}\b/.test(t) || countryOf(t.trim().toLowerCase()) ? ` ${t} ` : ' ')))
    .replace(/\bu s\b/g, 'us').replace(/\bu k\b/g, 'uk').split(' ').filter(Boolean);
}

/** May this word follow the title? The show's own country may (own.tags); "US" does when we don't know that. */
const sameTitle = (word, own) => SAME_TITLE.test(word) || (own.tags ? own.tags.has(countryOf(word)) : countryOf(word) === 'US');

/**
 * Does a release name open with one of the title's names, and go on with a year, an edition or a release tag?
 * Null when it doesn't, else { year }: the year that follows the title, or null without one.
 */
function opensWithTitle(text, own, editions) {
  const words = releaseWords(text);
  for (const name of own.names) {
    const n = wordsOfTitle(words, name);
    let i = n;
    while (n && i < words.length && (sameTitle(words[i], own) || editions.has(words[i]))) i++;
    if (!n) continue;
    if (YEAR.test(words[i])) {
      // Two years in a row, or one still to come: the first belongs to a longer title ("Blade Runner 2049").
      if (!YEAR.test(words[i + 1]) && Number(words[i]) <= new Date().getFullYear() + 1) return { year: Number(words[i]) };
    } else if (i === words.length || (STOP.test(words[i]) && (own.type !== 'movie' || !EPISODE_TAG.test(words[i])))) {
      return { year: null }; // "Star Wars Episode VII" isn't the film "Star Wars"
    }
  }
  return null;
}

/**
 * Which of these streams clearly name this title: "The.Office.US.S01E01" does for The Office, but not
 * "The.Middleman.S01E05" for The Middle, nor a name in another language, an abbreviation or no name at all.
 * One with another year is a namesake, but only if some release has the year we expect: ours can be wrong (the year
 * of a film's US release, say).
 * own: { type, names: [normalized names], years: [start, end] | null }; editions: more words that may follow the title.
 */
export function namedAfter(streams, own, editions = []) {
  const extra = new Set(editions.flatMap((w) => normalizeTitle(w).split(' ')));
  const named = new Map(); // stream -> year or null
  for (const s of streams) {
    for (const text of releaseNames(s)) {
      const hit = opensWithTitle(text, own, extra);
      if (hit) named.set(s, hit.year);
      if (hit || parseReleaseTitle(text)) break; // the first name that says anything decides
    }
  }
  const fits = (year) => !!own.years && year >= own.years[0] - 1 && year <= own.years[1] + 1;
  if ([...named.values()].some((y) => y != null && fits(y))) {
    for (const [s, y] of named) if (y != null && !fits(y)) named.delete(s);
  }
  return new Set(named.keys());
}

/** The country and year a stream's names give right after the title: { country, year }, each null without one. */
export function releaseOrigin(stream, own) {
  const out = { country: null, year: null };
  for (const text of releaseNames(stream)) {
    const words = releaseWords(text);
    for (const name of own.names) {
      const n = wordsOfTitle(words, name);
      if (!n) continue;
      for (const w of words.slice(n)) {
        if (countryOf(w)) out.country ??= countryOf(w);
        else if (YEAR.test(w)) out.year ??= Number(w);
        else if (!SAME_TITLE.test(w)) break;
      }
      break;
    }
  }
  return out;
}

const startsBefore = (a, b) => !!a.years && !!b.years && a.years[0] < b.years[0];

/**
 * Does a country after the title point at another show of that name? When one of them is from there and ours isn't;
 * or ours is too, among others, but an older show is from there alone: the Australian The Office is listed as made in
 * the United States and Australia, and "The.Office.US" is still the American one.
 */
export function isOthersCountry(country, own) {
  if (!own.countries?.length) return false;
  if (!own.countries.includes(country)) return own.others.some((o) => o.countries.includes(country));
  return own.countries.length > 1 && own.others.some((o) => o.countries.length === 1 && o.countries[0] === country && startsBefore(o, own));
}

/**
 * Is another show of our name better known (or older, when the catalog doesn't say)? Then a release that doesn't say
 * which one it is, "The.Office.S01E01", is probably that show.
 */
export const isLesserNamesake = (own) => (own.others || []).some((o) => (
  o.popularity != null && own.popularity != null ? o.popularity > own.popularity : startsBefore(o, own)));
