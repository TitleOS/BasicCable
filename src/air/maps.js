// The map under the planes: tiles from the US Geological Survey (public domain; it only covers the US) or, for
// anywhere else, from Esri, stitched once per place and size and kept in the data volume.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { log, VERSION } from '../config.js';
import { drawSvg } from './draw.js';

const UA = { 'user-agent': `BasicCable/${VERSION}` };
const TILE = 256;
const MAX_ZOOM = 16;
const KEEP = 12; // stitched maps kept
const EQUATOR_M = 156543.03392; // metres per pixel at zoom 0 on the equator

const usgs = (layer) => (x, y, z) => `https://basemap.nationalmap.gov/arcgis/rest/services/${layer}/MapServer/tile/${z}/${y}/${x}`;
const esri = (layer) => (x, y, z) => `https://server.arcgisonline.com/ArcGIS/rest/services/${layer}/MapServer/tile/${z}/${y}/${x}`;
export const LAYERS = {
  satellite: { us: usgs('USGSImageryOnly'), world: esri('World_Imagery'), shade: ['#000000', 0.2], night: false, blank: 3500, worldCredit: 'Map: Esri, Maxar, Earthstar Geographics' },
  street: { us: usgs('USGSTopo'), world: esri('World_Street_Map'), shade: ['#081020', 0.12], night: true, blank: 0, worldCredit: 'Map: Esri and its data providers' },
};
const US_CREDIT = 'Map: USGS The National Map';
// Turns a light map into a dark one: colours inverted, washed out and tinted blue.
const NIGHT = '<filter id="night" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feColorMatrix values="-0.35 -0.6 -0.12 0 1.09 -0.36 -0.62 -0.13 0 1.16 -0.38 -0.66 -0.14 0 1.29 0 0 0 1 0"/></filter>';

const US = [[24.4, -125, 49.4, -66.9], [51, -180, 71.6, -129.9], [18.8, -161, 22.4, -154.6], [17.6, -67.5, 18.6, -64.5]];
export const inUS = ({ lat, lon }) => US.some(([s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e);
export const mapCredit = (layer, center) => (inUS(center) ? US_CREDIT : LAYERS[layer].worldCredit);

/** Web Mercator pixel coordinates of a point at `zoom` (256-pixel tiles). */
export function worldPx(lat, lon, zoom) {
  const n = TILE * 2 ** zoom;
  const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  return { x: ((lon + 180) / 360) * n, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n };
}

/** The zoom (a fraction) at which one picture pixel is `metres` across at latitude `lat`. */
export const zoomFor = (lat, metres) => Math.log2((EQUATOR_M * Math.cos((lat * Math.PI) / 180)) / metres);

async function tile(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(20000) });
  const type = (res.headers.get('content-type') || '').split(';')[0];
  if (!res.ok || !/^image\/(png|jpeg)$/.test(type)) throw new Error(res.ok ? 'not a picture' : `HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  return { size: body.length, uri: `data:${type};base64,${body.toString('base64')}` };
}

/**
 * The tiles for a map with `center` at (cx, cy) of a width x height picture: which ones, and where each goes.
 * They come from the next sharper zoom level and are shrunk to fit.
 */
export function layTiles({ center, metresPerPx, width, height, cx, cy }) {
  const exact = zoomFor(center.lat, metresPerPx);
  const zoom = Math.max(1, Math.min(MAX_ZOOM, Math.ceil(exact - 0.02)));
  const k = 2 ** (exact - zoom); // picture pixels per tile pixel
  const c = worldPx(center.lat, center.lon, zoom);
  const n = 2 ** zoom;
  const tiles = [];
  for (let y = Math.max(0, Math.floor((c.y - cy / k) / TILE)); y <= Math.min(n - 1, Math.floor((c.y + (height - cy) / k) / TILE)); y++) {
    for (let x = Math.floor((c.x - cx / k) / TILE); x <= Math.floor((c.x + (width - cx) / k) / TILE); x++) {
      tiles.push({ x: ((x % n) + n) % n, y, left: cx + (x * TILE - c.x) * k, top: cy + (y * TILE - c.y) * k, size: TILE * k });
    }
  }
  return { zoom, tiles };
}

const jobs = new Map(); // file -> promise, so two that want the same map fetch it once

/** The stitched map (a PNG in `dir`), made if it isn't there yet. `view`: see layTiles. Resolves to its path. */
export function stitchedMap(layerName, view, { dir, fetchImpl = fetch } = {}) {
  const layer = LAYERS[layerName];
  const key = crypto.createHash('sha1').update(JSON.stringify([1, layerName, view])).digest('hex').slice(0, 16);
  const file = path.join(dir, `map-${layerName}-${key}.png`);
  if (jobs.has(file)) return jobs.get(file);
  if (fs.existsSync(file)) {
    fs.utimesSync(file, new Date(), new Date()); // in use: not one of the old ones to clear away
    return Promise.resolve(file);
  }
  const job = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const { zoom, tiles } = layTiles(view);
    const sources = inUS(view.center) ? [layer.us, layer.world] : [layer.world];
    let lastError = '';
    const queue = [...tiles];
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let t; (t = queue.shift());) {
        for (const [i, source] of sources.entries()) {
          try {
            const got = await tile(source(t.x, t.y, zoom), fetchImpl);
            // Past the border the USGS pictures are blank, which makes for a tiny file: ask the other source.
            if (i < sources.length - 1 && got.size < layer.blank) continue;
            t.uri = got.uri;
            break;
          } catch (e) { lastError = e.message; }
        }
      }
    }));
    const missing = tiles.filter((t) => !t.uri).length;
    if (missing === tiles.length) throw new Error(`the map didn't download (${lastError})`);
    if (missing) log.warn(`plane radar: ${missing} of ${tiles.length} map tiles didn't download (${lastError}); they stay dark`);
    const px = (n) => n.toFixed(2);
    const svg = [`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${view.width}" height="${view.height}" viewBox="0 0 ${view.width} ${view.height}">`,
      `<defs>${NIGHT}</defs><rect width="100%" height="100%" fill="#0b1220"/>`, layer.night ? '<g filter="url(#night)">' : '<g>',
      // A touch larger than their place, so no seam shows between them.
      ...tiles.filter((t) => t.uri).map((t) => `<image x="${px(t.left)}" y="${px(t.top)}" width="${px(t.size + 0.6)}" height="${px(t.size + 0.6)}" xlink:href="${t.uri}"/>`),
      `</g><rect width="100%" height="100%" fill="${layer.shade[0]}" fill-opacity="${layer.shade[1]}"/></svg>`].join('\n');
    const tmp = `${file}.tmp.png`;
    await drawSvg(svg, `${file}.svg`, ['-frames:v', '1', '-pix_fmt', 'rgb24', '-update', '1', tmp], 'the map');
    if (missing) return tmp; // used this once; the next song tries for a whole one
    fs.renameSync(tmp, file);
    fs.rmSync(`${file}.tmp.png`, { force: true });
    const old = fs.readdirSync(dir).filter((f) => /^map-.*\.png$/.test(f)).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const f of old.slice(KEEP)) fs.rmSync(f, { force: true });
    return file;
  })();
  jobs.set(file, job);
  job.finally(() => jobs.delete(file)).catch(() => {});
  return job;
}
