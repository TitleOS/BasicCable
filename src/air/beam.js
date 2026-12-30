// The radar's turning beam. Drawing it with the planes would mean a whole picture ten times a second, so it's a
// ready-made loop instead: one turn as small grey pictures that say how much the beam shows at each point, which
// the playout enlarges, colours and lays under the planes.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';

export const BEAM = { w: 760, h: 501, fps: 10, seconds: 12, color: '0x38d6ff', strength: 0.24, tail: 60 };

/** One picture of the beam pointing at `degrees` (0 is up, clockwise): a byte per pixel. */
export function beamPicture(degrees, { w, h, strength, tail } = BEAM, angles = beamAngles(w, h)) {
  const out = Buffer.allocUnsafe(w * h);
  for (let i = 0; i < out.length; i++) {
    let behind = degrees - angles[i];
    if (behind < 0) behind += 360;
    // A thin soft edge in front keeps the enlarged picture from looking stepped.
    out[i] = behind < tail ? 255 * strength * (1 - behind / tail) ** 1.6 : behind > 359.6 ? 255 * strength * (behind - 359.6) * 2.5 : 0;
  }
  return out;
}

export function beamAngles(w, h) {
  const a = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[y * w + x] = ((Math.atan2(x + 0.5 - w / 2, h / 2 - y - 0.5) * 180) / Math.PI + 360) % 360;
  return a;
}

let making = null;

/** The loop's file, made the first time (under a second). */
export function beamLoop(dir) {
  const { w, h, fps, seconds } = BEAM;
  const file = path.join(dir, 'beam-1.mkv');
  if (fs.existsSync(file)) return Promise.resolve(file);
  making ||= (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp.mkv`;
    const proc = spawn(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0', '-c:v', 'ffv1', '-g', '1', tmp], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.stdin.on('error', () => {});
    const done = new Promise((resolve, reject) => { proc.on('error', reject); proc.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`Could not draw the beam: ${err.trim().split('\n').pop()}`)))); });
    const angles = beamAngles(w, h);
    const n = fps * seconds;
    const feed = (async () => {
      for (let i = 0; i < n && proc.exitCode === null; i++) if (!proc.stdin.write(beamPicture((i * 360) / n, BEAM, angles))) await Promise.race([new Promise((r) => proc.stdin.once('drain', r)), done.catch(() => {})]);
      proc.stdin.end();
    })();
    await Promise.all([done, feed]);
    fs.renameSync(tmp, file);
    return file;
  })().finally(() => { making = null; });
  return making;
}
