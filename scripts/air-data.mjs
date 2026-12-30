// Makes the data files the plane radar channel ships with (run by hand, now and then, to refresh them):
//   src/air/flags/<code>.png   from flag-icons (MIT, see src/air/flags/LICENSE)
//   src/air/airports.json.gz   from OurAirports (public domain)
// Needs an ffmpeg built with librsvg, which the image has:
//   docker run --rm -v "$PWD":/w -w /w --entrypoint node <image> scripts/air-data.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { COUNTRY_CODES } from '../src/air/countries.js';

const FLAGS = 'https://cdn.jsdelivr.net/gh/lipis/flag-icons@7.5.0';
const AIRPORTS = 'https://davidmegginson.github.io/ourairports-data';
const run = promisify(execFile);
const out = path.join(import.meta.dirname, '..', 'src', 'air');
const text = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};

function csv(s) {
  const rows = [];
  let row = [], v = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) { if (c !== '"') v += c; else if (s[i + 1] === '"') { v += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(v); v = ''; }
    else if (c === '\n') { row.push(v.replace(/\r$/, '')); rows.push(row); row = []; v = ''; }
    else v += c;
  }
  const head = rows.shift();
  return rows.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ''])));
}

async function flags() {
  const dir = path.join(out, 'flags');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flags-'));
  fs.mkdirSync(dir, { recursive: true });
  const todo = [...COUNTRY_CODES];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let c; (c = todo.shift());) {
      const svg = path.join(tmp, `${c}.svg`);
      // The files don't say how big they are, and librsvg would then draw them on a square.
      const drawing = (await text(`${FLAGS}/flags/4x3/${c}.svg`)).replace(/<svg\b[^>]*>/, (tag) => tag.replace(/\s(?:width|height)="[^"]*"/g, '').replace('<svg', '<svg width="640" height="480"'));
      fs.writeFileSync(svg, drawing);
      await run('ffmpeg', ['-v', 'error', '-y', '-i', svg, '-vf', 'scale=64:48:flags=lanczos', '-frames:v', '1', '-pix_fmt', 'rgb24', '-update', '1', path.join(dir, `${c}.png`)]);
    }
  }));
  fs.writeFileSync(path.join(dir, 'LICENSE'), `The flags in this folder were made from flag-icons (https://github.com/lipis/flag-icons):\n\n${await text(`${FLAGS}/LICENSE`)}`);
  console.log(`${COUNTRY_CODES.length} flags`);
}

/** [code, 0 large | 1 medium | 2 small, has airline service, lat, lon, [[lat, lon, lat, lon, length in feet], ...]] */
async function airports() {
  const [list, runways] = await Promise.all([text(`${AIRPORTS}/airports.csv`), text(`${AIRPORTS}/runways.csv`)]);
  const n = (v) => Math.round(Number(v) * 1e4) / 1e4;
  const strips = new Map();
  for (const r of csv(runways)) {
    if (r.closed === '1' || !r.le_latitude_deg || !r.he_latitude_deg || !(Number(r.length_ft) >= 2500) || !/asp|con|pem|bit|tar|pav/i.test(r.surface)) continue;
    if (!strips.has(r.airport_ident)) strips.set(r.airport_ident, []);
    strips.get(r.airport_ident).push([n(r.le_latitude_deg), n(r.le_longitude_deg), n(r.he_latitude_deg), n(r.he_longitude_deg), Number(r.length_ft)]);
  }
  const kinds = { large_airport: 0, medium_airport: 1, small_airport: 2 };
  const rows = csv(list).filter((a) => a.type in kinds).map((a) => [a.iata_code || a.local_code || a.icao_code || a.ident, kinds[a.type], a.scheduled_service === 'yes' ? 1 : 0, n(a.latitude_deg), n(a.longitude_deg), strips.get(a.ident) || []])
    .filter((a) => (a[1] < 2 ? a[5].length || a[2] : a[5].some((r) => r[4] >= 5000)));
  const gz = zlib.gzipSync(JSON.stringify(rows), { level: 9 });
  fs.writeFileSync(path.join(out, 'airports.json.gz'), gz);
  console.log(`${rows.length} airports, ${Math.round(gz.length / 1024)} KB`);
}

await Promise.all([flags(), airports()]);
