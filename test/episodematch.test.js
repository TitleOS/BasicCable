import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-epmatch-'));
const { store } = await import('../src/db.js');
const { titleParts, titledEpisodes, matchFile, isSameEpisode } = await import('../src/episodematch.js');
const { findStreams } = await import('../src/picker.js');

const OFFICE = 'tt0386676';
const video = (season, episode, title) => ({ id: `${OFFICE}:${season}:${episode}`, season, episode, title });
const videos = [
  video(5, 1, 'Weight Loss'), video(5, 2, 'Business Ethics'), video(5, 3, 'Baby Shower'), video(5, 12, 'Prince Family Paper'),
  video(5, 13, 'Stress Relief'), video(5, 14, 'Lecture Circuit (1)'), video(5, 15, 'Lecture Circuit (2)'), video(5, 16, 'Blood Drive'),
  video(2, 17, 'Shroud of Darkness'), video(2, 18, 'The Forgotten Droid'), video(2, 19, 'The Mystery of Chopper Base'),
  video(7, 11, 'Classy Christmas (1)'), video(7, 12, 'Classy Christmas (2)'), video(7, 13, 'Ultimatum'),
];
const eps = titledEpisodes(videos);
const ep = (s, e) => eps.find((x) => x.season === s && x.episode === e);
const check = (name, s, e, list = eps) => matchFile({ behaviorHints: { filename: name } }, list.find((x) => x.season === s && x.episode === e), list);

test('part numbers are told apart from the title', () => {
  assert.deepEqual(titleParts('Lecture Circuit (2)'), { base: 'lecture circuit', part: 2 });
  assert.deepEqual(titleParts('Fun Run, Part 2'), { base: 'fun run', part: 2 });
  assert.deepEqual(titleParts('Space Pt. II'), { base: 'space', part: 2 });
  assert.deepEqual(titleParts('Apollo 13'), { base: 'apollo 13', part: null });
});

test('a file name that carries another episode\'s title is spotted', () => {
  for (const name of [
    'The Office (US) (2005) - S05E02 - Weight Loss (2) (1080p BluRay x265 Silence).mkv',
    'The Office  Superfan Episodes S05e02 Weight Loss Part 2 (Extended Cut).mp4',
    'The.Office.US.S05E02.Weight.Loss.Pt.2.1080p.AMZN.WEB-DL.Rus.Eng_TeamHD.mkv',
    'E02 Weight Loss Part 2.mp4',
    'The Office 5x02 Weight Loss.mkv',
    '502 - Weight Loss.mkv',
  ]) {
    const m = check(name, 5, 2);
    assert.equal(m.match, 'other', name);
    assert.equal(m.episode.episode, 1, name);
  }
  assert.equal(check('The Office S05E02 Business Ethics Extended Cut 1080p.mkv', 5, 2).match, 'own');
  const part = check('The Office - S05E15 - Lecture Circuit (1) (1080p).mkv', 5, 15);
  assert.equal(part.match, 'other');
  assert.equal(part.episode.episode, 14);
});

test('anything less than certain leaves the number at its word', () => {
  for (const name of [
    'The.Office.S05E02.1080p.BluRay.x265-RARBG.mp4', // no title
    'The.Office.S05E02.EXTENDED.1080p.WEBRip.mkv',
    'The Office S05E02 Weight Loss Seconda Parte.mkv', // words we don't know after it
    'The Office S05E02 Weight Loss and Business Ethics.mkv', // both
    'The Office S05E01E02 Weight Loss 1080p.mkv', // one file of both episodes
    'Business stuff.mkv',
  ]) assert.equal(check(name, 5, 2).match, 'unknown', name);
  assert.equal(matchFile({ title: 'No file name' }, ep(5, 2), eps).match, 'unknown');
  const simpsons = titledEpisodes([
    { id: 'a', season: 2, episode: 3, title: 'Treehouse of Horror' }, { id: 'b', season: 3, episode: 7, title: 'Treehouse of Horror II' },
    { id: 'c', season: 3, episode: 8, title: 'Episode 8' }, { id: 'd', season: 3, episode: 9, title: 'Episode 9' },
  ]);
  assert.equal(check('The Simpsons S03E07 Treehouse of Horror 2 720p.mkv', 3, 7, simpsons).match, 'unknown');
  assert.equal(check('The Simpsons S03E08 Episode 9 720p.mkv', 3, 8, simpsons).match, 'unknown');
});

test('a file from another number must be the same part', () => {
  const same = (name, s, e) => isSameEpisode(check(name, s, e), ep(s, e));
  assert.equal(same('The Office S05E14 Stress Relief (1) 1080p.mkv', 5, 13), true, 'split in two: the first half');
  assert.equal(same('The Office S05E15 Stress Relief (2) 1080p.mkv', 5, 13), false);
  assert.equal(same('The Office S05E17 Lecture Circuit (2) 1080p.mkv', 5, 15), true);
  assert.equal(same('The Office S07E11 Classy Christmas 1080p.mkv', 7, 12), false, 'both halves in one is not part 2');
});

test('findStreams follows a preferred release to the number it gives the episode', async () => {
  store.cacheSet(`meta:series:${OFFICE}`, { id: OFFICE, name: 'The Office', videos });
  const superfan = { 2: 'Weight Loss Part 2', 3: 'Business Ethics', 14: 'Stress Relief Part 1', 15: 'Stress Relief Part 2', 16: 'Lecture Circuit Part 1' };
  const normal = { 2: 'Business Ethics', 3: 'Baby Shower', 14: 'Lecture Circuit (1)', 15: 'Lecture Circuit (2)', 16: 'Blood Drive' };
  const late = { 11: 'Classy Christmas', 12: 'Ultimatum' };
  const asked = [];
  const server = http.createServer((req, res) => {
    const [, s, e] = decodeURIComponent(req.url).match(/tt\d+:(\d+):(\d+)\.json/);
    asked.push(`${s}:${e}`);
    if (s === '2' && e === '16') return res.writeHead(500).end();
    const n = `S0${s}E${String(e).padStart(2, '0')}`;
    const stream = (tag, name) => ({ name: '[TB+] Torrentio\n1080p', title: `${tag} 1080p`, url: `https://cdn.example/${tag}-${s}-${e}`, behaviorHints: { filename: name } });
    const streams = [];
    if (s === '2') {
      // Nothing preferred; most releases are one ahead, and the only one named right here is a bonus clip.
      const ahead = { 17: 'The Forgotten Droid', 18: 'The Mystery of Chopper Base' };
      streams.push(stream('Main', `Rebels - ${n} - ${ahead[e]} (1080p).mkv`), stream('Other', `Rebels.${n}.${ahead[e]}.1080p.mkv`));
      if (e === '18') streams.push(stream('Untitled', `Rebels.${n}.1080p.mkv`), stream('Extras', `Rebels.Extras.${n}.The.Forgotten.Droid.1080p.mkv`));
    } else if (s === '5') {
      if (normal[e]) streams.push(stream('Normal', `The Office - ${n} - ${normal[e]} (1080p).mkv`));
      if (superfan[e]) streams.push(stream('Superfan', `The Office Superfan ${n} ${superfan[e]} (Extended Cut).mkv`), stream('Superfan-untitled', `The Office ${n} 1080p.mkv`));
    } else {
      streams.push(stream('Superfan', `The Office Superfan ${n} ${late[e]} (Extended Cut).mkv`));
      if (e === '12') streams.push(stream('Normal', `The Office - ${n} - Classy Christmas (2) (1080p).mkv`));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ streams }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  store.saveSettings({ streamAddons: [`http://127.0.0.1:${server.address().port}/manifest.json`], preferKeywords: ['Superfan'] });
  const find = async (s, e) => {
    asked.length = 0;
    const list = await findStreams({ type: 'series', meta_id: OFFICE, video_id: `${OFFICE}:${s}:${e}`, title: 'The Office' }, { id: 960, resolution: 1080, options: {} });
    return list.map((c) => c.url.split('/').pop());
  };
  try {
    assert.deepEqual(await find(5, 2), ['Superfan-5-3', 'Normal-5-2']);
    assert.deepEqual(asked, ['5:2', '5:3']);
    assert.deepEqual(await find(5, 14), ['Superfan-5-16', 'Normal-5-14'], 'two behind: found in two steps');
    assert.deepEqual(asked, ['5:14', '5:15', '5:16']);
    assert.deepEqual(await find(7, 12), ['Normal-7-12'], 'no Superfan file of just this part: the normal release');
    assert.deepEqual(await find(2, 18), ['Main-2-17', 'Other-2-17', 'Extras-2-18'], 'without a preferred word too');
    assert.deepEqual(asked, ['2:18', '2:17']);
    await assert.rejects(() => find(2, 17), /trying again later/, 'the second lookup failed: an outage, not an unplayable episode');
    assert.equal((await find(5, 16))[0], 'Normal-5-16', 'the right title beats a preferred release of another episode');
  } finally {
    server.close();
    store.saveSettings({ streamAddons: [] });
  }
});
