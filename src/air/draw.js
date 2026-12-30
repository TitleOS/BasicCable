// Running ffmpeg to turn drawings into pictures, for the plane radar channel.

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { config } from '../config.js';

/** Run ffmpeg; resolves to what it wrote to stdout (a Buffer). */
export const ffmpeg = (args, what) => new Promise((resolve, reject) => execFile(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args],
  { timeout: 60000, encoding: 'buffer', maxBuffer: 64 * 1048576 },
  (err, stdout, stderr) => (err ? reject(new Error(`Could not draw ${what}: ${String(stderr || err.message).trim().split('\n').pop()}`)) : resolve(stdout))));

/** Draw an SVG (through a file next to it) with `args` as the output; the SVG file is removed again. */
export async function drawSvg(svg, file, args, what, before = []) {
  fs.writeFileSync(file, svg);
  try {
    return await ffmpeg([...before, '-i', file, ...args], what);
  } finally {
    fs.rmSync(file, { force: true });
  }
}
