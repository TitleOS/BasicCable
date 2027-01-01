import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-playout-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hls-'));
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('a copied video with keyframes too far apart stops at the long segment, which is never published', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-gop-'));
  const src = path.join(dir, 'long-gop.mkv');
  // Keyframes every 4s for the first 20s, then none for 30s.
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=50',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10000', '-sc_threshold', '0', '-force_key_frames', '0,4,8,12,16,20', src]);
  // A runner without its playout loop: just the segment bookkeeping runFfmpeg needs.
  const r = Object.create(ChannelRunner.prototype);
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0,
    contentTotal: 0, maxTarget: 6, visible: 0, timeBase: Date.now(), waiters: [], stopped: false });
  r.pruneFiles = () => {};
  const out = await r.runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', src, '-map', '0:v:0', '-c:v', 'copy'], { maxSegment: 12 });
  assert.ok(out.longSegment > 12, `found the long segment (${out.longSegment})`);
  assert.ok(Math.abs(out.seconds - 20) < 0.5, `kept the 20s before it (${out.seconds})`);
  assert.ok(r.segments.every((s) => s.duration <= 12));
  assert.ok(r.maxTarget <= 12, `the target duration was not stretched (${r.maxTarget})`);
  await new Promise((res) => setTimeout(res, 200));
  const left = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
  assert.deepEqual(left.sort(), r.segments.map((s) => s.name).sort(), 'the long segment and anything after it were deleted');
});

test('a copied video with ordinary keyframes stays copied, also where one comes just before a cut was due', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-kf-'));
  const src = path.join(dir, 'usual.mkv');
  // Never more than 10s apart; 6s segments would pass over the one at 5.5s and run to 15.5s.
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=40',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10000', '-sc_threshold', '0', '-force_key_frames', '0,5.5,15.5,25.5,35.5', src]);
  const r = Object.create(ChannelRunner.prototype);
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0,
    contentTotal: 0, maxTarget: 6, visible: 0, timeBase: Date.now(), waiters: [], stopped: false });
  r.pruneFiles = () => {};
  const out = await r.runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', src, '-map', '0:v:0', '-c:v', 'copy'], { maxSegment: 12 });
  assert.equal(out.longSegment, 0);
  assert.ok(Math.abs(out.seconds - 40) < 0.5, `all of it (${out.seconds})`);
  assert.ok(r.segments.every((s) => s.duration <= 10.5));
});

test('a run that delivers no video adds nothing to the playlist', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-empty-'));
  const src = path.join(dir, 'short.mkv');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=25:duration=8',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', src]);
  const r = Object.create(ChannelRunner.prototype);
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0,
    contentTotal: 0, maxTarget: 6, visible: 0, timeBase: null, waiters: [], stopped: false });
  r.pruneFiles = () => {};
  const run = (...seek) => r.runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', ...seek, '-i', src, '-map', '0:v:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50']);
  // Read from past its end, as when a debrid link gives an early end of file: ffmpeg exits cleanly with an empty segment.
  const first = await run('-ss', '60');
  assert.deepEqual([first.code, first.seconds, r.segments.length], [0, 0, 0]);
  assert.ok(!r.anchored, 'the channel has not started yet');
  await run();
  const before = r.segments.length;
  assert.ok(before > 0);
  await run('-ss', '60');
  assert.equal(r.segments.length, before);
  await run();
  assert.ok(r.segments.every((s) => s.duration > 0 && fs.statSync(path.join(dir, s.name)).size > 0));
  assert.deepEqual(r.segments.map((s) => s.seq), r.segments.map((_, i) => i), 'no gap in the numbering');
  assert.deepEqual(r.segments.filter((s) => s.disc).map((s) => s.program), [4], 'one break, where the next video starts');
  assert.ok(!fs.existsSync(path.join(dir, 'p1_00000.ts')) && !fs.existsSync(path.join(dir, 'p3_00000.ts')));
});

test('the timeline starts with the first segment, and 30s of video is published straight away', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tune-'));
  const r = Object.create(ChannelRunner.prototype);
  // As on tune-in: the channel's clock was read 10s ago, before finding and opening its stream.
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0,
    contentTotal: 0, maxTarget: 6, visible: 0, timeBase: Date.now() - 10000, waiters: [], stopped: false });
  r.pruneFiles = () => {};
  const before = Date.now();
  await r.runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=25:duration=60',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50']);
  assert.ok(r.timeBase >= before, 'the time spent getting the stream ready does not count');
  const shown = r.segments.slice(0, r.visibleCount());
  const end = shown.at(-1).contentStart + shown.at(-1).duration;
  assert.ok(end >= 30 && end < 40, `published up to ${end}s of the 60s`);
});

test('the live playlist lists a minute of video even when segments are 2s, and keeps their files 30s behind it', async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const r = Object.create(ChannelRunner.prototype);
  // 20 copied 6s segments, then a re-encoded part in 2s segments (as from a long-keyframe fallback or the Up next box).
  const segments = [];
  let t = 0;
  for (let i = 0; i < 60; i++) {
    const duration = i < 20 ? 6 : 2;
    segments.push({ name: `p${i < 20 ? 1 : 2}_${String(i).padStart(5, '0')}.ts`, duration, program: i < 20 ? 1 : 2, index: i, seq: i, disc: i === 20, contentStart: t });
    t += duration;
  }
  // Everything is published: the live position is 30s (the preroll) before the end.
  Object.assign(r, { channelId: 0, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'st-window-')), segments, programs: new Map(), maxTarget: 6, visible: 0, timeBase: Date.now() - (t - 30) * 1000 });
  assert.equal(r.visibleCount(), 60);
  const listed = r.playlist().split('\n').filter((l) => l.startsWith('#EXTINF')).map((l) => Number(l.slice(8, -1)));
  const listedSeconds = listed.reduce((a, b) => a + b, 0);
  assert.ok(listedSeconds >= 60 && listedSeconds < 62, `lists ${listedSeconds}s, not 20s`);
  assert.equal(listed.length, 30);
  assert.match(r.playlist(), /#EXT-X-DISCONTINUITY-SEQUENCE:1\n/, 'the discontinuity before the window is counted');
  r.pruneFiles();
  const kept = segments.filter((s) => !s.deleted);
  const keptSeconds = kept.reduce((a, s) => a + s.duration, 0);
  assert.ok(keptSeconds >= 90 && keptSeconds < 96, `files kept for ${keptSeconds}s`);
  // Long copied segments keep the old floor: 10 listed, 3 more kept.
  const long = Array.from({ length: 30 }, (_, i) => ({ name: `p1_${i}.ts`, duration: 10, program: 1, index: i, seq: i, disc: false, contentStart: i * 10 }));
  Object.assign(r, { segments: long, visible: 0, timeBase: Date.now() - (300 - 30) * 1000 });
  assert.equal(r.playlist().split('\n').filter((l) => l.startsWith('#EXTINF')).length, 10);
  r.pruneFiles();
  assert.equal(long.filter((s) => !s.deleted).length, 13);
});

test('copied H.265 loses its Dolby Vision data on channels that prefer HDR10, and only there', async () => {
  const { ChannelRunner, copyFilter } = await import('../src/playout.js');
  const dv = (dv_profile) => ({ codec_name: 'hevc', side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile }] });
  const drop = ['-bsf:v', 'filter_units=remove_types=62-63'], keep = ['-bsf:v', 'hevc_metadata'];
  assert.deepEqual(copyFilter(dv(8), true), drop);
  assert.deepEqual(copyFilter(dv(7), true), drop);
  assert.deepEqual(copyFilter({ codec_name: 'hevc' }, true), drop, 'the file does not have to say so');
  assert.deepEqual(copyFilter(dv(5), true), keep, 'no HDR10 picture underneath');
  assert.deepEqual(copyFilter(dv(8), false), keep);
  assert.deepEqual(copyFilter({ codec_name: 'h264' }, true), []);
  const r = Object.create(ChannelRunner.prototype);
  const args = (options, opts) => r.mainArgs({ url: 'http://x/y' }, { video: dv(8), audio: [] }, { options }, 0, 60, null, opts).join(' ');
  assert.match(args({ preferHdr10: true }), /-c:v copy -bsf:v filter_units=remove_types=62-63/);
  assert.match(args({}), /-c:v copy -bsf:v hevc_metadata/, 'off by default');
  assert.match(args({ preferHdr: true, avoidDolbyVision: true }), /-c:v copy -bsf:v hevc_metadata/);
  assert.match(args({ preferHdr10: true, avoidDolbyVision: false }), /-c:v copy -bsf:v hevc_metadata/);
  assert.doesNotMatch(args({ preferHdr10: true }, { transcode: true }), /-bsf/);
});

const hasX265 = (() => { try { return /libx265/.test(execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return false; } })();

test('copied H.265 whose decoder settings change along the way still shows the same picture', { skip: !hasX265 && 'ffmpeg with libx265 not installed' }, async () => {
  const { copyFilter } = await import('../src/playout.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hevc-'));
  const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { encoding: 'utf8', cwd: dir });
  // Two encodes with different settings, joined: the file's header has the first one's, the second carries its own.
  for (const [name, qp] of [['a', 12], ['b', 40]]) {
    ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=3', '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-x265-params', `log-level=none:repeat-headers=1:keyint=25:bframes=0:${qp === 40 ? 'sign-hide=1:qp=40:cbqpoffs=6' : 'qp=12'}`, `${name}.hevc`);
  }
  fs.writeFileSync(path.join(dir, 'both.hevc'), Buffer.concat(['a', 'b'].map((n) => fs.readFileSync(path.join(dir, `${n}.hevc`)))));
  ff('-framerate', '25', '-i', 'both.hevc', '-c', 'copy', 'both.mkv');
  const frames = (file) => ff('-i', file, '-map', '0:v', '-f', 'framemd5', '-').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim());
  const source = frames('both.mkv');
  assert.equal(source.length, 150);
  // Sets of decoder settings (unit type 32 starts one) in the video: one per keyframe, 6 in all. ffmpeg 7 puts its
  // repeat after the video's own, which garbles the picture; ffmpeg 8 puts it before, which only shows in the count.
  const settings = (file) => {
    const b = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-c', 'copy', '-f', 'hevc', '-'], { cwd: dir, maxBuffer: 1 << 26 });
    let n = 0;
    for (let i = b.indexOf('000001', 0, 'hex'); i >= 0; i = b.indexOf('000001', i + 3, 'hex')) if (((b[i + 3] >> 1) & 63) === 32) n++;
    return n;
  };
  for (const allow of [true, false]) {
    ff('-y', '-i', 'both.mkv', '-map', '0:v:0', '-c:v', 'copy', ...copyFilter({ codec_name: 'hevc' }, !allow), '-f', 'mpegts', 'out.ts');
    assert.deepEqual(frames('out.ts'), source);
    assert.equal(settings('out.ts'), 6, 'the settings are not repeated');
  }
});

test('an MP4 reads its text subtitles over their own connection; other files and burned-in tracks do not', async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const r = Object.create(ChannelRunner.prototype);
  r.capsBurst = true;
  const cand = { url: 'https://debrid.example/file', headers: { Referer: 'https://example.test/' } };
  const audio = [{ codec_name: 'aac', channels: 2, tags: { language: 'eng' } }];
  const channel = { options: {} };
  const inputs = (args) => args.filter((a) => a === '-i').length;
  const vtt = { index: 2, delivery: 'vtt', stream: { codec_name: 'mov_text' } };
  const mp4 = r.mainArgs(cand, { container: 'mov,mp4,m4a,3gp,3g2,mj2', audio, video: {} }, channel, 800, 120, vtt);
  assert.equal(inputs(mp4), 2);
  assert.equal(mp4.filter((a) => a === '-headers').length, 2, 'both connections send the headers');
  assert.equal(mp4.filter((a) => a === '-ss').length, 2, 'both start at the same point');
  assert.equal(mp4.filter((a) => a === '-readrate').length, 2, 'both are paced');
  assert.ok(mp4.indexOf('-t') > mp4.lastIndexOf('-i'), 'the length is an output option');
  assert.equal(mp4[mp4.indexOf('webvtt') - 2], '1:s:2');
  assert.ok(mp4.includes('0:v:0') && mp4.includes('0:a:0'), 'picture and sound stay on the first connection');
  const mkv = r.mainArgs(cand, { container: 'matroska,webm', audio, video: {} }, channel, 800, 120, { ...vtt, stream: { codec_name: 'subrip' } });
  assert.equal(inputs(mkv), 1);
  assert.equal(mkv[mkv.indexOf('webvtt') - 2], '0:s:2');
  const unknown = r.mainArgs(cand, { audio, video: {} }, channel, 800, 120, vtt);
  assert.equal(inputs(unknown), 1, 'a stream saved before the container was recorded');
  const none = r.mainArgs(cand, { container: 'mov,mp4', audio, video: {} }, channel, 800, 120, null);
  assert.equal(inputs(none), 1);
});

test('a channel falling behind real time is logged once a minute, with its speed, until it catches up', async (t) => {
  const { ChannelRunner } = await import('../src/playout.js');
  const { log } = await import('../src/config.js');
  const warned = [], told = [];
  t.mock.method(log, 'warn', (m) => warned.push(m));
  t.mock.method(log, 'info', (m) => told.push(m));
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const r = Object.create(ChannelRunner.prototype);
  Object.assign(r, { channelId: 4, anchored: true, timeBase: 1_000_000, contentTotal: 10 });
  r.noteLag('copying the video'); // 10s ahead
  t.mock.timers.tick(11_000); r.noteLag('copying the video'); // 1s behind: within the margin
  assert.equal(warned.length, 0);
  t.mock.timers.tick(21_000); r.contentTotal = 25; r.noteLag('copying the video'); // 32s in, 25s made
  assert.equal(warned.length, 1);
  assert.match(warned[0], /channel 4: 7s behind real time, making video at 0\.47x \(copying the video\)/);
  t.mock.timers.tick(30_000); r.contentTotal = 50; r.noteLag('copying the video');
  assert.equal(warned.length, 1, 'not again within the minute');
  t.mock.timers.tick(31_000); r.contentTotal = 75; r.noteLag('copying the video');
  assert.equal(warned.length, 2);
  r.contentTotal = 200; r.noteLag('copying the video');
  assert.match(told.at(-1), /channel 4: back ahead of real time after 61s/);
  assert.equal(r.lag, null);
});

test('the Buffer setting sets how far ahead a channel reads, within its share of the space', async (t) => {
  const { ChannelRunner } = await import('../src/playout.js');
  const { store } = await import('../src/db.js');
  const { config } = await import('../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-buffer-'));
  const r = Object.create(ChannelRunner.prototype);
  r.dir = dir;
  let free = 8e9;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: free / 4096, bsize: 4096 }));
  const at = (seconds, info, max) => { store.saveSettings({ bufferSeconds: seconds }); return Math.round(r.leadTarget(info, max)); };
  const hd = { bitrate: 8e6 }; // 1 MB a second
  assert.equal(store.getSettings().bufferSeconds, 120, 'two minutes unless changed');
  assert.equal(at(120, hd), 120);
  assert.equal(at(600, hd), 600);
  assert.equal(at(45, hd), 45);
  assert.equal(at(0, hd), 0, 'off');
  // At the usual length a 4K remux is held to 300 MB; a longer buffer is asked for, so only the space limits it.
  assert.equal(at(120, { bitrate: 80e6 }), 31);
  assert.equal(at(180, { bitrate: 80e6 }), 180);
  assert.equal(at(100000, hd), 2000, 'a quarter of the free space');
  // What the channel has buffered itself doesn't shrink its share.
  free = 8e9 - 3e6;
  fs.writeFileSync(path.join(dir, 'p1_00000.ts'), Buffer.alloc(3e6));
  assert.equal(at(100000, hd), 2000);
  assert.equal(at(600, null, 120), 120, 'generated channels keep to the usual length');
  config.readAheadMB = 100;
  assert.equal(at(600, hd), 105, 'READ_AHEAD_MB still caps it when set');
  config.readAheadMB = null;
});

test('the Buffer setting takes any whole number of seconds from 0 up', async () => {
  const { ops } = await import('../src/api.js');
  for (const [given, saved] of [['300', 300], [0, 0], [86400, 86400], ['90.4', 90]]) {
    assert.equal((await ops.applySettings({ bufferSeconds: given })).bufferSeconds, saved);
  }
  for (const bad of ['', null, 'two minutes', -5, Infinity]) {
    await assert.rejects(ops.applySettings({ bufferSeconds: bad }), /number of seconds/, String(bad));
  }
  assert.equal((await ops.applySettings({ oneStreamPerIp: true })).bufferSeconds, 90, 'left alone by other changes');
});

test('a channel whose playout loop hits an unexpected error carries on', async () => {
  const { ChannelRunner } = await import('../src/playout.js');
  const { store } = await import('../src/db.js');
  const ch = store.createChannel({ name: 'Bumpy' });
  const epgAt = store.epgAt;
  let calls = 0;
  let r;
  const again = new Promise((resolve) => {
    store.epgAt = () => {
      if (++calls > 1) { r.stopped = true; resolve(); }
      throw new Error('disk full (simulated)');
    };
  });
  const timeout = setTimeout(() => {}, 10000);
  try {
    r = new ChannelRunner(ch.id);
    await Promise.race([again, new Promise((_, no) => setTimeout(() => no(new Error('the channel never came back')), 8000).unref())]);
    await r.loop;
    assert.equal(calls, 2, 'and a stopped channel stays stopped');
  } finally {
    clearTimeout(timeout);
    store.epgAt = epgAt;
    r.stop();
  }
});
