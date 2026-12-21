import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-prefetch-'));
const { pickPlayable } = await import('../src/prefetch.js');

const item = { video_id: 'tt1:1:1', title: 'Show', season: 1, episode: 1, start: 0, end: 30 * 60000 };
const channel = { id: 1, number: 1, resolution: 1080, options: {} };
// Ranked candidates: score [preferred, named after the title, resolution rank, hdr, dv, uncached, order], as rankStreams makes them.
const cand = (name, score) => ({ url: name, label: name, score });
const english = [{ codec_name: 'subrip', tags: { language: 'eng' } }];
const probes = (files) => {
  const asked = [];
  const fn = async (url) => {
    asked.push(url);
    return files[url] === undefined ? null : { duration: 1700, subtitles: files[url] };
  };
  return { fn, asked };
};

test('a release without subtitles gives way to an equally ranked one that has them', async () => {
  const p = probes({ a: [], b: [], c: english });
  const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0, 0]), cand('b', [1, 0, 0, 0, 0, 0, 1]), cand('c', [1, 0, 0, 0, 0, 0, 2])], item, channel, p.fn);
  assert.equal(got.cand.url, 'c');
});

test('an unlabelled subtitle track does not count, but still plays if nothing better turns up', async () => {
  const unlabelled = [{ codec_name: 'subrip', tags: {} }];
  let p = probes({ a: [], b: unlabelled, c: english });
  let got = await pickPlayable(['a', 'b', 'c'].map((n, i) => cand(n, [1, 0, 0, 0, 0, 0, i])), item, channel, p.fn);
  assert.equal(got.cand.url, 'c');
  p = probes({ a: unlabelled, b: [] });
  got = await pickPlayable(['a', 'b'].map((n, i) => cand(n, [1, 0, 0, 0, 0, 0, i])), item, channel, p.fn);
  assert.equal(got.cand.url, 'a');
});

test('only two more releases are tried, and the first plays when none has subtitles', async () => {
  const p = probes({ a: [], b: [], c: [], d: english });
  const list = ['a', 'b', 'c', 'd'].map((n, i) => cand(n, [1, 0, 0, 0, 0, 0, i]));
  const got = await pickPlayable(list, item, channel, p.fn);
  assert.equal(got.cand.url, 'a');
  assert.deepEqual(p.asked, ['a', 'b', 'c']);
});

test('a lower resolution, uncached or differently named release is never picked just for its subtitles', async () => {
  for (const score of [[1, 0, 1, 0, 0, 0, 1], [1, 0, 0, 0, 0, 1, 1], [1, 1, 0, 0, 0, 0, 1]]) {
    const p = probes({ a: [], b: english });
    const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0, 0]), cand('b', score)], item, channel, p.fn);
    assert.equal(got.cand.url, 'a');
    assert.deepEqual(p.asked, ['a'], 'the other release was not probed');
  }
});

test('with subtitles off, the first release that plays is used', async () => {
  const p = probes({ a: [], b: english });
  const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0, 0]), cand('b', [1, 0, 0, 0, 0, 0, 1])], item, { ...channel, options: { subtitles: 'off' } }, p.fn);
  assert.equal(got.cand.url, 'a');
  assert.deepEqual(p.asked, ['a']);
});

test('releases that fail to probe are skipped as before', async () => {
  const p = probes({ b: english });
  const got = await pickPlayable([cand('a', [1, 0, 0, 0, 0, 0, 0]), cand('b', [1, 0, 1, 0, 0, 0, 1])], item, channel, p.fn);
  assert.equal(got.cand.url, 'b');
  assert.equal(await pickPlayable([cand('x', [1, 0, 0, 0, 0, 0, 0])], item, channel, p.fn), null);
});

test('a release whose file is another resolution than its name says is ranked as what it is', async () => {
  const { probedResolution } = await import('../src/picker.js');
  assert.equal(probedResolution({ width: 1920, height: 800 }), 1080, 'letterboxed');
  assert.equal(probedResolution({ width: 1440, height: 1080 }), 1080, '4:3');
  assert.equal(probedResolution({ width: 3840, height: 1608 }), 2160);
  assert.equal(probedResolution({ width: 720, height: 576 }), 576);
  assert.equal(probedResolution(undefined), null);

  // A 4K channel: "Disney 4K to 1080-FHD" ranks first as 4K, but its file is 1080p. The real 4K release behind it
  // wins, and among 1080p releases it goes behind the correctly named ones.
  const uhd = { ...channel, resolution: 2160, options: { subtitles: 'off' } };
  const r = (name, resolution, rank, order) => ({ url: name, label: name, resolution, score: [1, 0, rank, 0, 0, 0, order] });
  const sizes = { fake4k: [1920, 1080], real4k: [3840, 2160], web: [1920, 1080] };
  const asked = [];
  const fn = async (url) => { asked.push(url); return { duration: 1500, subtitles: [], video: { width: sizes[url][0], height: sizes[url][1] } }; };
  let got = await pickPlayable([r('fake4k', 2160, 0, 0), r('real4k', 2160, 0, 1), r('web', 1080, 2, 2)], item, uhd, fn);
  assert.equal(got.cand.url, 'real4k');
  asked.length = 0;
  got = await pickPlayable([r('fake4k', 2160, 0, 0), r('web', 1080, 2, 1)], item, uhd, fn);
  assert.equal(got.cand.url, 'web', 'though the addon listed it first');
  assert.deepEqual(asked, ['fake4k', 'web']);
  got = await pickPlayable([r('fake4k', 2160, 0, 0)], item, uhd, fn);
  assert.equal(got.cand.url, 'fake4k', 'still played when nothing else is there');
  assert.equal(got.cand.resolution, 1080);
});

test('at most five releases are opened for one program; the rest wait for the next try', async () => {
  const list = Array.from({ length: 12 }, (_, i) => cand(`dead${i}`, [1, 0, 0, 0, 0, 0, i]));
  const p = probes({});
  await assert.rejects(() => pickPlayable(list, item, channel, p.fn), (e) => /the first 5/.test(e.message) && e.othersMayPlay === true);
  assert.equal(p.asked.length, 5);
  // All of a short list failing means nothing plays, as before.
  assert.equal(await pickPlayable(list.slice(0, 5), item, channel, p.fn), null);
  // A release already found to play is used, even when the limit is reached behind it.
  const q = probes({ ok: [] });
  const got = await pickPlayable([cand('ok', [1, 0, 0, 0, 0, 0, 0]), ...list.map((c, i) => ({ ...c, score: [1, 0, 0, 0, 0, 0, i + 1] }))], item, channel, q.fn);
  assert.equal(got.cand.url, 'ok');
  assert.equal(q.asked.length, 5);
});

test('releases that all turned out to be another resolution are still used once the limit is reached', async () => {
  const uhd = { ...channel, resolution: 2160, options: { subtitles: 'off' } };
  const list = Array.from({ length: 8 }, (_, i) => ({ url: `fake${i}`, label: `fake${i}`, resolution: 2160, score: [1, 0, 0, 0, 0, 0, i] }));
  let asked = 0;
  const got = await pickPlayable(list, item, uhd, async () => { asked++; return { duration: 1500, subtitles: [], video: { width: 1920, height: 1080 } }; });
  assert.equal(got.cand.url, 'fake0');
  assert.equal(asked, 5);
});
