// The plane radar's pictures, as SVG: what stays put for a song (the radar's rings and airports, the panels, the
// song) and, over it, what is drawn again every second (planes, paths, labels, counts, the details card).
// Everything is laid out for 1920x1080; a channel at another size gets the same drawing scaled.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { textWidthEm } from '../newscard.js';
import { fit } from '../sportscard.js';
import { positionAt, isHelicopter } from './tracker.js';
import { worldPx, zoomFor } from './maps.js';

export const W = 1920;
export const H = 1080;
export const BAR_Y = 1002;
export const PANEL_W = 400; // the modern radar's side panel
export const CLOCK_BOX = { x: 1200, y: 1000, w: 700, h: 92 };

const SANS = "Montserrat, 'DejaVu Sans', Arial, sans-serif";
const MONO = "'DejaVu Sans Mono', monospace";
const HERE = import.meta.dirname;
const METRES_PER_NM = 1852;
const FILL = 0.94; // the chosen range reaches this far up the picture
const SPOT_MS = 15000; // each plane's turn on the details card
const SLOT_LOYALTY = 500; // how much better another place must be before a label moves

const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
const r1 = (n) => Math.round(n * 10) / 10;
const rad = (d) => (d * Math.PI) / 180;

export const STYLES = {
  map: { song: '#b4bccb', bar: '#080c16', dim: '#b4bccb', accent: '#ffb454', icon: 1.35, outline: '#0b0f18', plain: '#ffd27a', lift: 0 },
  radar: { song: '#a9bdd6', bar: '#07101c', dim: '#a9bdd6', accent: '#38d6ff', icon: 1.2, outline: '#04080f', plain: '#7fe3ff', lift: 4 },
};
const styleOf = (look) => (look === 'radar' ? 'radar' : 'map');

const doc = (body, { width, height, defs = '', font = SANS }) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${W} ${H}" font-family="${font}">${defs ? `<defs>${defs}</defs>` : ''}\n${body.join('\n')}\n</svg>`;

// ---------------------------------------------------------------------------
// where things go

/** Distance (nautical miles) and bearing from one point to another. */
export function rangeAndBearing(from, to) {
  const [a, b] = [rad(from.lat), rad(to.lat)];
  const dLon = rad(to.lon - from.lon);
  const h = Math.sin((b - a) / 2) ** 2 + Math.cos(a) * Math.cos(b) * Math.sin(dLon / 2) ** 2;
  const nm = 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
  const brg = (Math.atan2(Math.sin(dLon) * Math.cos(b), Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(dLon)) * 180) / Math.PI;
  return { nm, brg: (brg + 360) % 360 };
}

/**
 * How places land on the picture, home in the middle and `range` nautical miles reaching up and down: the map
 * follows its tiles (Web Mercator); on the radar distances and bearings from home are true.
 */
export function makeView(look, center, range) {
  const radar = look === 'radar';
  const cx = radar ? (W - PANEL_W) / 2 : W / 2;
  const cy = BAR_Y / 2;
  const pxPerNm = (BAR_Y * FILL) / 2 / range;
  const metresPerPx = METRES_PER_NM / pxPerNm;
  const view = { look, center, range, cx, cy, pxPerNm, metresPerPx, right: radar ? W - PANEL_W : W };
  if (radar) {
    view.project = (lat, lon) => {
      const { nm, brg } = rangeAndBearing(center, { lat, lon });
      return { x: cx + Math.sin(rad(brg)) * nm * pxPerNm, y: cy - Math.cos(rad(brg)) * nm * pxPerNm };
    };
  } else {
    const zoom = zoomFor(center.lat, metresPerPx);
    const c = worldPx(center.lat, center.lon, zoom);
    const n = 256 * 2 ** zoom;
    view.project = (lat, lon) => {
      const p = worldPx(lat, lon, zoom);
      let dx = p.x - c.x;
      if (dx > n / 2) dx -= n; else if (dx < -n / 2) dx += n; // across the date line
      return { x: cx + dx, y: cy + p.y - c.y };
    };
  }
  return view;
}

/** What the map maker needs for a view (see maps.js). */
export const tileView = (view) => ({ center: view.center, metresPerPx: Math.round(view.metresPerPx * 1e4) / 1e4, width: W, height: H, cx: view.cx, cy: view.cy });

// ---------------------------------------------------------------------------
// words

const TITLED = (s) => String(s || '').toLowerCase().replace(/(^|[\s(-])([a-z])/g, (m, a, b) => a + b.toUpperCase())
  .replace(/\b(Erj|Emb|Crj|Atr|Dhc|Bae|Md|Dc|Ec|Aw|As|Uh|Ch|Pa|Rv|Sr|Da|Tbm|Pc|Max)\b/g, (m) => m.toUpperCase()).replace(/-([0-9]+)([a-z]+)\b/g, (m, n, l) => `-${n}${l.toUpperCase()}`);

/** A short name for a plane's model: "BOEING 737-800" is "737-800", "BELL 407" is "Bell 407"; one without a number is its type code. */
export function modelName(p) {
  const long = String(p.long || '').replace(/\s*\(.*$/, '').trim();
  const maker = long.split(/\s+/)[0] || '';
  let bare = long.slice(maker.length).trim();
  if (bare.length > 12) bare = bare.split(/\s+/)[0]; // "787-8 Dreamliner" is "787-8"
  if (!bare || bare.length > 12 || !/\d/.test(bare)) return p.type || bare;
  if (!/^\d{1,3}$/.test(bare)) return bare;
  const both = `${TITLED(maker)} ${bare}`;
  return both.length <= 13 ? both : bare;
}

const rising = (p) => (p.rate >= 300 ? '↑' : p.rate <= -300 ? '↓' : '');
const arrow = (p) => (rising(p) ? ` <tspan font-family="'DejaVu Sans'">${rising(p)}</tspan>` : ''); // not in the card font
const thousands = (n) => Math.round(n).toLocaleString('en-US');
const feet = (p) => (p.ground ? 'On the ground' : p.alt == null ? '' : `${thousands(Math.round(p.alt / 100) * 100)} ft`);
const miles = (nm) => `${nm < 10 ? nm.toFixed(1) : Math.round(nm)} nm`;

/**
 * The line of figures under a registration, as { svg, text } (`text` without the markup, to measure). The map
 * writes them out; the radar abbreviates as controllers' screens do: hundreds of feet, then knots.
 */
export function figures(p, detail, style) {
  const radar = style === 'radar';
  const want = detail === 'auto' ? (radar ? 'speed' : 'altitude') : detail;
  if (want === 'none') return null;
  const speed = want !== 'altitude' && p.gs != null ? Math.round(p.gs) : null;
  if (radar) {
    const alt = p.ground ? 'GND' : p.alt == null ? '---' : String(Math.max(0, Math.round(p.alt / 100))).padStart(3, '0');
    const s = `${alt}${rising(p) || ' '}${speed == null ? '' : ` ${speed}`}`.trimEnd();
    return { svg: s, text: s };
  }
  const parts = [p.ground ? 'On the ground' : feet(p) && `${feet(p)}${arrow(p)}`, speed == null ? '' : `${speed} kt`].filter(Boolean);
  return parts.length ? { svg: parts.join(' · '), text: parts.join(' · ').replace(/<[^>]+>/g, '') } : null;
}

/** tar1090's altitude colours: orange near the ground, green through the middle, purple at cruise. */
export function altitudeColor(p, light = 58) {
  if (p.ground) return `hsl(0, 0%, ${Math.min(90, light + 14)}%)`;
  if (p.alt == null) return `hsl(0, 0%, ${Math.min(95, light + 27)}%)`;
  const stops = [[0, 20], [2000, 20], [10000, 140], [40000, 300]];
  const a = Math.max(0, Math.min(40000, p.alt));
  let hue = 300;
  for (let i = 1; i < stops.length; i++) {
    if (a > stops[i][0]) continue;
    const [a0, h0] = stops[i - 1], [a1, h1] = stops[i];
    hue = h0 + ((h1 - h0) * (a - a0)) / (a1 - a0);
    break;
  }
  return `hsl(${Math.round(hue)}, 88%, ${light}%)`;
}

// ---------------------------------------------------------------------------
// icons and flags

const PLANE = 'M0,-15 L2.2,-10 L2.2,-3.5 L13,2.5 L13,5.5 L2.2,3 L2,9 L5.5,12 L5.5,14.5 L0,13.2 L-5.5,14.5 L-5.5,12 L-2,9 L-2.2,3 L-13,5.5 L-13,2.5 L-2.2,-3.5 L-2.2,-10 Z';
const SIZE = { A1: 0.8, A2: 0.95, A3: 1.15, A4: 1.25, A5: 1.4, A6: 1.1, B1: 0.75, B4: 0.75, B6: 0.7 };
const TURN = (p) => (Number.isFinite(p.track) ? Math.round(p.track) : 0);

function planeIcon(p, x, y, { fill, stroke, k }) {
  const s = Math.round((SIZE[p.category] || 1) * k * 100) / 100;
  return `<path transform="translate(${r1(x)},${r1(y)}) rotate(${TURN(p)}) scale(${s})" d="${PLANE}" fill="${fill}" stroke="${stroke}" stroke-width="1.2" stroke-linejoin="round"/>`;
}

function helicopterIcon(p, x, y, { fill, stroke, k }) {
  return `<g transform="translate(${r1(x)},${r1(y)}) rotate(${TURN(p)}) scale(${Math.round(1.2 * k * 100) / 100})"><circle r="15" fill="${fill}" fill-opacity="0.14"/>`
    + `<g stroke="${stroke}" stroke-width="1.2" stroke-linejoin="round"><path d="M-1.4,6 L-0.8,20 L0.8,20 L1.4,6 Z" fill="${fill}"/><path d="M-4.2,17.6 H4.2 V20 H-4.2 Z" fill="${fill}"/>`
    + `<path d="M0,-11 C4.6,-11 5.4,-5 5.2,0 C5,5 3,8.5 0,8.5 C-3,8.5 -5,5 -5.2,0 C-5.4,-5 -4.6,-11 0,-11 Z" fill="${fill}"/></g>`
    + `<path d="M-14.5,-5.5 L14.5,5.5 M5.5,-14.5 L-5.5,14.5" stroke="${fill}" stroke-width="1.7" stroke-linecap="round"/></g>`;
}
const icon = (p, x, y, o) => (isHelicopter(p) ? helicopterIcon : planeIcon)(p, x, y, o);

const flagData = new Map();
function flagUri(code) {
  if (!flagData.has(code)) {
    let uri = null;
    try { uri = `data:image/png;base64,${fs.readFileSync(path.join(HERE, 'flags', `${code}.png`)).toString('base64')}`; } catch { /* no picture of this one */ }
    flagData.set(code, uri);
  }
  return flagData.get(code);
}
/** Each flag used is put in the drawing once and pointed to from wherever it shows. */
function flagSheet() {
  const used = new Set();
  return {
    has: (p) => !!(p.country && flagUri(p.country)),
    draw(p, x, y, h) { // x, y: top left
      used.add(p.country);
      const w = (h * 4) / 3;
      return `<use xlink:href="#flag-${p.country}" transform="translate(${r1(x)},${r1(y)}) scale(${r1(w * 100 / 64) / 100})"/><rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${h}" fill="none" stroke="#000" stroke-opacity="0.6"/>`;
    },
    defs: () => [...used].map((c) => `<image id="flag-${c}" width="64" height="48" xlink:href="${flagUri(c)}"/>`).join(''),
  };
}

// ---------------------------------------------------------------------------
// labels

const TYPE = {
  map: { small: 18, name: 21, nums: 16, weight: 600, width: (s, size, bold) => textWidthEm(s, bold) * size, model: '#e6ebf5', gap: 24 },
  radar: { small: 16, name: 19, nums: 16, weight: 400, width: (s, size) => s.length * 0.602 * size, model: '#a9bdd6', gap: 22 },
};

/** What's written at a plane: lines of { h, w, draw(centre x, top y) }, the registration always among them. */
function labelLines(p, cfg, style, flags, color) {
  const T = TYPE[style];
  const halo = style === 'map' ? ' stroke="#000" stroke-width="4.5" stroke-opacity="0.75" paint-order="stroke" stroke-linejoin="round"' : '';
  const line = (svg, plain, size, fill, weight, extra = '') => ({
    h: Math.round(size * 1.14), w: T.width(plain, size, weight >= 600),
    draw: (cx, y) => `<text x="${r1(cx)}" y="${r1(y + size * 0.93)}" fill="${fill}" font-size="${size}" font-weight="${weight}" text-anchor="middle"${extra}${halo}>${svg}</text>`,
  });
  const out = [];
  if (p.alarm) out.push(line(esc(p.alarm), p.alarm, T.small, '#ff6b6b', 700));
  const model = cfg.label === 'flag' ? '' : `${cfg.military && p.military ? 'MIL ' : ''}${modelName(p)}`.trim();
  const flag = cfg.label !== 'model' && flags.has(p);
  if (model && flag) {
    const t = line(esc(model), model, T.small, p.military && cfg.military ? '#ffc861' : T.model, T.weight);
    const fh = Math.round(T.small * 0.86), fw = (fh * 4) / 3 + 6;
    out.push({ h: t.h, w: t.w + fw, draw: (cx, y) => flags.draw(p, cx - (t.w + fw) / 2, y + (t.h - fh) / 2, fh) + t.draw(cx + fw / 2, y) });
  } else if (model) out.push(line(esc(model), model, T.small, p.military && cfg.military ? '#ffc861' : T.model, T.weight));
  else if (flag) {
    const fh = style === 'map' ? 22 : 18;
    out.push({ h: fh + 3, w: (fh * 4) / 3, draw: (cx, y) => flags.draw(p, cx - (fh * 2) / 3, y, fh) });
  }
  const name = p.reg || p.flight || p.hex.toUpperCase();
  out.push(line(esc(name), name, T.name, '#fff', 700));
  if (cfg.detail === 'full' && p.flight && p.flight !== name) out.push(line(esc(p.flight), p.flight, T.nums, '#dfe6f2', T.weight));
  const f = figures(p, cfg.detail === 'full' ? 'speed' : cfg.detail, style);
  if (f) out.push(line(f.svg, f.text, T.nums, color, T.weight, ' xml:space="preserve"'));
  return out;
}

/**
 * Put each label under its icon or, where that would cover something, at the side that covers least. `slots`
 * remembers each plane's side between pictures, so a label only moves for a clearly better place.
 */
export function placeLabels(items, bounds, { slots = new Map(), reserved = [] } = {}) {
  const taken = [...items.map((i) => ({ x: i.x - 20, y: i.y - 20, w: 40, h: 40, k: 3 })), ...reserved.map((b) => ({ ...b, k: 4 }))];
  const over = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const seen = new Set();
  // Always in the same order, or labels would trade places from one second to the next.
  for (const i of [...items].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const g = i.gap;
    const spots = [[-i.w / 2, g], [g, -i.h / 2], [-g - i.w, -i.h / 2], [-i.w / 2, -g - i.h], [g, g * 0.6], [-g - i.w, g * 0.6], [g, -g - i.h * 0.7], [-g - i.w, -g - i.h * 0.7], [-i.w / 2, g + 34], [-i.w / 2, -g - i.h - 34]];
    let best = null;
    for (const [n, [dx, dy]] of spots.entries()) {
      const b = { x: i.x + dx, y: i.y + dy, w: i.w, h: i.h };
      const out = b.x < bounds.x || b.y < bounds.y || b.x + b.w > bounds.x + bounds.w || b.y + b.h > bounds.y + bounds.h;
      const cost = taken.reduce((s, t) => s + over(b, t) * (t.k || 1), 0) + n * 12 + (out ? 5000 : 0) - (slots.get(i.id) === n ? SLOT_LOYALTY : 0);
      if (!best || cost < best.cost) best = { ...b, cost, n };
    }
    slots.set(i.id, best.n);
    seen.add(i.id);
    i.box = best;
    taken.push(best);
  }
  for (const id of slots.keys()) if (!seen.has(id)) slots.delete(id);
  return items;
}

// ---------------------------------------------------------------------------
// what stays put

let allAirports = null;
/** Airports in reach of the radar, runways and all (from OurAirports; see scripts/air-data.mjs). */
export function airportsNear(center, nm) {
  allAirports ||= JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(HERE, 'airports.json.gz'))));
  const dLat = nm / 60;
  const dLon = Math.min(180, dLat / Math.max(0.05, Math.cos(rad(center.lat))));
  return allAirports.filter((a) => Math.abs(a[3] - center.lat) < dLat && Math.min(Math.abs(a[4] - center.lon), 360 - Math.abs(a[4] - center.lon)) < dLon)
    .map(([code, kind, service, lat, lon, runways]) => ({ code, kind, service: !!service, lat, lon, runways }));
}

function bottomBar(style, nowPlaying) {
  const S = STYLES[style];
  const song = fit(nowPlaying, 780, 23);
  return [`<rect y="${BAR_Y}" width="${W}" height="${H - BAR_Y}" fill="${S.bar}"/><rect y="${BAR_Y}" width="${W}" height="2" fill="${S.accent}" fill-opacity="0.6"/>`,
    song ? `<text x="700" y="${BAR_Y + 50}" fill="${S.song}" font-size="23"><tspan font-family="'DejaVu Sans'">♪</tspan> ${esc(song)}</text>` : ''];
}

/** The map style's still parts, to go over the map itself: a scale, the credit, home and the bottom bar. */
export function mapStill({ width, height, view, nowPlaying = '', credit = '', hideHome = false }) {
  const halo = 'stroke="#000" stroke-width="4" stroke-opacity="0.7" paint-order="stroke" stroke-linejoin="round"';
  const nm = [1, 2, 5, 10, 20, 50].filter((n) => n * view.pxPerNm <= 170).pop() || 1;
  const len = Math.round(nm * view.pxPerNm);
  const x = W - 48 - len, y = BAR_Y - 28;
  return doc([
    hideHome ? '' : `<circle cx="${view.cx}" cy="${view.cy}" r="7" fill="#fff" stroke="#111" stroke-width="2"/><circle cx="${view.cx}" cy="${view.cy}" r="2.5" fill="#111"/>`,
    `<path d="M${x},${y - 8} V${y} H${x + len} V${y - 8}" stroke="#fff" stroke-width="3" fill="none"/><text x="${x + len / 2}" y="${y - 14}" fill="#fff" font-size="18" font-weight="700" text-anchor="middle" ${halo}>${nm} nm</text>`,
    credit ? `<text x="48" y="${BAR_Y - 16}" fill="#fff" fill-opacity="0.85" font-size="16" ${halo}>${esc(credit)}</text>` : '',
    ...bottomBar('map', nowPlaying)], { width, height });
}

const RING_STEP = { 10: 2, 25: 5, 50: 10, 100: 20, 150: 30 };

/** The radar style's still parts. Also sets view.keep: the spots (big airports) that labels should leave clear. */
export function radarStill({ width, height, view, nowPlaying = '', hideHome = false }) {
  const { cx, cy, pxPerNm: k, range, right } = view;
  const C = STYLES.radar.accent;
  const far = Math.hypot(cx, cy);
  const o = [`<rect width="${W}" height="${H}" fill="#050a12"/><g clip-path="url(#scope)"><rect width="${right}" height="${BAR_Y}" fill="url(#deep)"/>`];
  const step = RING_STEP[range] || range / 5;
  for (let r = step; r * k < far; r += step) {
    const main = r === range;
    o.push(`<circle cx="${cx}" cy="${cy}" r="${r1(r * k)}" fill="none" stroke="${C}" stroke-opacity="${main ? 0.42 : 0.17}" stroke-width="${main ? 1.8 : 1.2}"/>`);
    const at = { x: cx + r * k * Math.SQRT1_2 + 5, y: cy - r * k * Math.SQRT1_2 - 4 };
    if (at.y > 14) o.push(`<text x="${r1(at.x)}" y="${r1(at.y)}" fill="${C}" fill-opacity="0.6" font-size="14">${r}</text>`);
  }
  for (let a = 0; a < 360; a += 30) o.push(`<path d="M${r1(cx + Math.sin(rad(a)) * step * k)},${r1(cy - Math.cos(rad(a)) * step * k)} L${r1(cx + Math.sin(rad(a)) * far)},${r1(cy - Math.cos(rad(a)) * far)}" stroke="${C}" stroke-opacity="0.09"/>`);
  // Runways lie as they really do, drawn larger than life when they'd be too small to see.
  const grow = Math.max(1, (range <= 50 ? 34 : 24) / (1.65 * k));
  view.keep = [];
  for (const a of airportsNear(view.center, far / k)) {
    if ((a.kind === 2 && range > 50) || (a.kind === 1 && !a.service && range > 100)) continue;
    const { x, y } = view.project(a.lat, a.lon);
    if (x < 0 || y < 0 || x > right || y > BAR_Y) continue;
    const big = a.kind < 2;
    for (const [la1, lo1, la2, lo2] of a.runways) {
      const at = (la, lo) => { const q = view.project(la, lo); return `${r1(x + (q.x - x) * grow)},${r1(y + (q.y - y) * grow)}`; };
      o.push(`<path d="M${at(la1, lo1)} L${at(la2, lo2)}" stroke="#d6e4f5" stroke-opacity="${big ? 0.75 : 0.3}" stroke-width="${big ? 3 : 1.8}"/>`);
    }
    if (!big) continue;
    const drop = Math.min(60, Math.max(30, 1.1 * k));
    o.push(`<text x="${r1(x)}" y="${r1(y + drop)}" fill="#d6e4f5" fill-opacity="0.65" font-size="15" text-anchor="middle">${esc(a.code)}</text>`);
    if (a.service) view.keep.push({ x: x - 26, y: y - 22, w: 52, h: drop + 26 });
  }
  if (!hideHome) o.push(`<path d="M${cx - 9},${cy} H${cx + 9} M${cx},${cy - 9} V${cy + 9}" stroke="#fff" stroke-width="2"/>`);
  o.push('</g>', `<rect x="${right}" width="${PANEL_W}" height="${BAR_Y}" fill="#07101c"/><rect x="${right}" width="2" height="${BAR_Y}" fill="${C}" fill-opacity="0.45"/>`,
    `<g font-family="${SANS}"><circle cx="${right + 37}" cy="52" r="8" fill="#ff3b30"/><text x="${right + 58}" y="62" fill="#fff" font-size="28" font-weight="700" letter-spacing="2">AIR TRAFFIC</text><text x="${W - 28}" y="62" fill="${C}" font-size="19" font-weight="700" text-anchor="end">${range} NM</text>`,
    ...bottomBar('radar', nowPlaying), '</g>');
  return doc(o, { width, height, font: MONO, defs: `<radialGradient id="deep" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="${r1(right * 0.62)}"><stop offset="0" stop-color="#0b1a2b"/><stop offset="1" stop-color="#050a12"/></radialGradient><clipPath id="scope"><rect width="${right}" height="${BAR_Y}"/></clipPath>` });
}

// ---------------------------------------------------------------------------
// what moves

/** What a channel's pictures remember from one second to the next. */
export const createScene = () => ({ slots: new Map(), spot: null, shownAt: new Map(), corner: null });

/** Whose turn it is on the details card: emergencies first, then the nearest that hasn't been up lately. */
export function pickSpotlight(scene, shown, at) {
  const flying = shown.filter((p) => !p.ground && (p.reg || p.flight));
  const alarm = flying.find((p) => p.alarm);
  const current = flying.find((p) => p.hex === scene.spot?.hex);
  if (current && at < scene.spot.until && at >= scene.spot.until - SPOT_MS && (!alarm || current.alarm)) return current;
  const next = alarm || [...flying].sort((a, b) => (scene.shownAt.get(a.hex) || 0) - (scene.shownAt.get(b.hex) || 0) || a.nm - b.nm)[0] || null;
  if (next) scene.shownAt.set(next.hex, at);
  if (scene.shownAt.size > 500) scene.shownAt.clear();
  scene.spot = next && { hex: next.hex, until: at + SPOT_MS };
  scene.corner = null; // the map's card may move along with it
  return next;
}

function cardFigures(p) {
  return [['ALTITUDE', p.ground ? 'Ground' : p.alt == null ? '—' : `${feet(p)}${arrow(p)}`], ['SPEED', p.gs == null ? '—' : `${Math.round(p.gs)} kt`], ['DISTANCE', miles(p.nm)]];
}
const cardModel = (p) => TITLED(String(p.long || '').replace(/\s*\(.*$/, '')) || p.type || 'Model not known';

function trail(p, view, minutes) {
  const from = minutes ? p.at - minutes * 60e3 : -Infinity;
  const pts = [];
  let prev = null;
  for (const [lat, lon, t] of p.trail) {
    if (t < from) continue;
    const q = view.project(lat, lon);
    if (prev && Math.abs(q.x - prev.x) + Math.abs(q.y - prev.y) < 2) continue;
    pts.push(q);
    prev = q;
  }
  pts.push({ x: p.x, y: p.y });
  return pts;
}

const RADAR_TRAIL_MINUTES = 5; // the radar's paths fade out, so they needn't be long

/**
 * The planes at time `at` (ms) on a transparent picture. `planes`: the tracker's, each with what's known of it
 * (reg, type, long, desc, military). Resolves nothing: returns { svg, airplanes, helicopters }.
 */
export function planesPicture(planes, { width, height, view, cfg, scene = createScene(), at = Date.now(), error = '' }) {
  const style = styleOf(view.look);
  const S = STYLES[style];
  const radar = style === 'radar';
  const { right, pxPerNm: k } = view;
  const flags = flagSheet();
  const colour = (p, light) => (p.alarm ? '#ff5a5a' : cfg.altitudeColors ? altitudeColor(p, light + S.lift) : S.plain);
  const all = planes
    .filter((p) => !(cfg.hideGround && p.ground) && !(cfg.minAlt != null && !p.ground && (p.alt ?? cfg.minAlt) < cfg.minAlt) && !(cfg.maxAlt != null && (p.alt ?? cfg.maxAlt) > cfg.maxAlt))
    .map((p) => { const pos = positionAt(p, at); return { ...p, at, ...rangeAndBearing(view.center, pos), ...view.project(pos.lat, pos.lon) }; });
  const shown = all.filter((p) => p.x > 8 && p.y > 8 && p.x < right - 8 && p.y < BAR_Y - 8).sort((a, b) => a.nm - b.nm);
  const o = [`<g clip-path="url(#sky)">`];

  if (cfg.trails !== 'off') {
    const short = cfg.trails === 'short';
    for (const p of all) {
      const pts = trail(p, view, short ? 2 : radar ? RADAR_TRAIL_MINUTES : 0);
      if (pts.length < 2) continue;
      if (!radar) { o.push(`<polyline points="${pts.map((q) => `${r1(q.x)},${r1(q.y)}`).join(' ')}" fill="none" stroke="${colour(p, 62)}" stroke-width="3" stroke-opacity="0.8" stroke-linejoin="round" stroke-linecap="round"/>`); continue; }
      // In a dozen stretches, each fainter than the next: a path that fades with age.
      const n = Math.min(12, pts.length - 1);
      for (let i = 0; i < n; i++) {
        const part = pts.slice(Math.floor((i * (pts.length - 1)) / n), Math.floor(((i + 1) * (pts.length - 1)) / n) + 1);
        o.push(`<polyline points="${part.map((q) => `${r1(q.x)},${r1(q.y)}`).join(' ')}" fill="none" stroke="${colour(p, 58)}" stroke-width="2.4" stroke-opacity="${Math.round((55 * (i + 1)) / n) / 100}"/>`);
      }
    }
  }

  const spot = cfg.spotlight ? pickSpotlight(scene, shown, at) : null;
  const reserved = radar ? [...(view.keep || [])] : [];
  let card = null;
  if (spot && !radar) {
    // The card takes the emptiest corner and stays there until the next plane's turn.
    const size = { w: 440, h: 196 };
    if (!scene.corner) {
      const crowd = (c) => shown.filter((p) => p.x > c.x - 40 && p.x < c.x + size.w + 40 && p.y > c.y - 90 && p.y < c.y + size.h + 40).length + (shown.some((p) => p.hex === spot.hex && p.x > c.x - 60 && p.x < c.x + size.w + 60 && p.y > c.y - 60 && p.y < c.y + size.h + 60) ? 50 : 0);
      scene.corner = [{ x: W - 480, y: 36 }, { x: 40, y: 36 }, { x: 40, y: BAR_Y - 260 }, { x: W - 480, y: BAR_Y - 290 }].map((c) => ({ ...c, n: crowd(c) })).sort((a, b) => a.n - b.n)[0];
    }
    card = { ...size, x: scene.corner.x, y: scene.corner.y };
    reserved.push(card);
  }
  const visible = card ? shown.filter((p) => !(p.x > card.x && p.x < card.x + card.w && p.y > card.y && p.y < card.y + card.h)) : shown;

  for (const p of visible) {
    if (radar && p.gs > 0 && !p.ground && Number.isFinite(p.track)) { // where it will be in a minute
      const l = Math.min(120, (p.gs / 60) * k);
      o.push(`<path d="M${r1(p.x)},${r1(p.y)} l${r1(Math.sin(rad(p.track)) * l)},${r1(-Math.cos(rad(p.track)) * l)}" stroke="${colour(p, 61)}" stroke-opacity="0.75" stroke-width="1.8"/>`);
    }
    if (p.alarm) o.push(`<circle cx="${r1(p.x)}" cy="${r1(p.y)}" r="31" fill="#ff3030" fill-opacity="0.18" stroke="#ff5a5a" stroke-width="3"/>`);
    else if (p.military && cfg.military) o.push(`<circle cx="${r1(p.x)}" cy="${r1(p.y)}" r="25" fill="none" stroke="#ffc861" stroke-width="2"/>`);
    o.push(icon(p, p.x, p.y, { fill: colour(p, 58), stroke: S.outline, k: S.icon }));
  }
  if (spot && visible.includes(spot)) {
    const [x, y] = [r1(spot.x), r1(spot.y)];
    o.push(radar ? `<path transform="translate(${x},${y})" d="M-26,-14 v-12 h12 M14,-26 h12 v12 M26,14 v12 h-12 M-14,26 h-12 v-12" stroke="#fff" stroke-width="2.5" fill="none"/>`
      : `<circle cx="${x}" cy="${y}" r="29" fill="none" stroke="#fff" stroke-width="2.5" stroke-dasharray="9 6"/>`);
  }

  const labels = visible.map((p) => {
    const lines = labelLines(p, cfg, style, flags, colour(p, radar ? 70 : 78));
    return { id: p.hex, x: p.x, y: p.y, lines, w: Math.max(...lines.map((l) => l.w)) + 4, h: lines.reduce((s, l) => s + l.h, 0) + 2, gap: TYPE[style].gap + (p.alarm ? 12 : p.military && cfg.military ? 5 : 0) }; // clear of its ring
  });
  placeLabels(labels, { x: 0, y: 0, w: right, h: BAR_Y }, { slots: scene.slots, reserved });
  for (const l of labels) {
    if (radar) o.push(`<rect x="${r1(l.box.x - 2)}" y="${r1(l.box.y - 1)}" width="${r1(l.box.w + 4)}" height="${l.box.h + 2}" rx="3" fill="#050a12" fill-opacity="0.55"/>`);
    let y = l.box.y + 1;
    for (const line of l.lines) { o.push(line.draw(l.box.x + l.box.w / 2, y)); y += line.h; }
  }
  o.push('</g>');

  if (radar) o.push(...sidePanel(shown, spot, { view, cfg, flags, colour }));
  else if (spot) o.push(...mapCard(spot, card, flags, colour));

  const note = error && !shown.length ? 'Your tar1090 isn\'t answering. Planes will be back when it does.' : !shown.length ? 'Quiet skies: nothing in range right now' : '';
  if (note) {
    const w = textWidthEm(note, true) * 26 + 60;
    o.push(`<g font-family="${SANS}"><rect x="${r1(right / 2 - w / 2)}" y="60" width="${r1(w)}" height="58" rx="29" fill="#080c16" fill-opacity="0.86"/><text x="${right / 2}" y="98" fill="#fff" font-size="26" font-weight="600" text-anchor="middle">${esc(note)}</text></g>`);
  }

  // The counts are in every picture, and must be: ffmpeg takes a BMP that is see-through all over for a solid one.
  const helicopters = shown.filter(isHelicopter).length;
  const airplanes = shown.length - helicopters;
  const count = (x, pic, n, one) => {
    const digits = 34 + String(n).length * 26;
    return `${icon(pic, x, BAR_Y + 40, { fill: S.accent, stroke: 'none', k: 1.5 })}<text x="${x + 38}" y="${BAR_Y + 53}" fill="#fff" font-size="38" font-weight="700">${n}</text><text x="${x + digits + 14}" y="${BAR_Y + 53}" fill="${S.dim}" font-size="23">${one}${n === 1 ? '' : 's'}</text>`;
  };
  o.push(`<g font-family="${SANS}">${count(70, { category: 'A3', track: 45 }, airplanes, 'airplane')}${count(370, { category: 'A7', track: 45 }, helicopters, 'helicopter')}</g>`);
  return { svg: doc(o, { width, height, font: radar ? MONO : SANS, defs: `<clipPath id="sky"><rect width="${right}" height="${BAR_Y}"/></clipPath>${flags.defs()}` }), airplanes, helicopters };
}

function mapCard(p, c, flags, colour) {
  const o = [`<g transform="translate(${c.x},${c.y})"><rect width="${c.w}" height="${c.h}" rx="14" fill="#080c16" fill-opacity="0.86"/><rect width="8" height="${c.h}" rx="4" fill="${colour(p, 58)}"/>`];
  const under = [cardModel(p), p.flight && p.flight !== p.reg ? p.reg : ''].filter(Boolean).join(' · ');
  o.push(`<text x="32" y="46" fill="#fff" font-size="32" font-weight="700">${esc(p.flight || p.reg || p.hex.toUpperCase())}</text>`, flags.has(p) ? flags.draw(p, c.w - 58, 20, 30) : '',
    `<text x="32" y="80" fill="${p.alarm ? '#ff6b6b' : '#c9ced9'}" font-size="21">${esc(fit(p.alarm ? `${p.alarm} · ${under}` : under, c.w - 60, 21))}</text>`);
  cardFigures(p).forEach(([a, b], i) => o.push(`<text x="${32 + i * 146}" y="126" fill="#8f9ab0" font-size="15" font-weight="700" letter-spacing="1">${a}</text><text x="${32 + i * 146}" y="158" fill="#fff" font-size="23" font-weight="700">${b}</text>`));
  return [...o, '</g>'];
}

function sidePanel(shown, spot, { view, flags, colour }) {
  const x0 = view.right + 28, inner = PANEL_W - 56;
  const C = STYLES.radar.accent;
  const o = [];
  let top = 100;
  if (spot) {
    o.push(`<rect x="${x0}" y="92" width="${inner}" height="262" rx="10" fill="#0c1a2b" stroke="${spot.alarm ? '#ff5a5a' : C}" stroke-opacity="${spot.alarm ? 1 : 0.5}"/>`,
      `<g font-family="${SANS}"><text x="${x0 + 20}" y="140" fill="#fff" font-size="33" font-weight="700">${esc(spot.flight || spot.reg || spot.hex.toUpperCase())}</text>`, flags.has(spot) ? flags.draw(spot, W - 98, 112, 32) : '',
      `<text x="${x0 + 20}" y="172" fill="${spot.alarm ? '#ff6b6b' : '#a9bdd6'}" font-size="19">${esc(fit(spot.alarm || cardModel(spot), inner - 36, 19))}</text>`);
    const [alt, speed, dist] = cardFigures(spot);
    [['REGISTRATION', esc(spot.reg || '—')], dist, alt, speed].forEach(([a, b], i) => {
      const x = x0 + 20 + (i % 2) * 170, y = 214 + (i >> 1) * 70;
      o.push(`<text x="${x}" y="${y}" fill="#6f87a6" font-size="14" font-weight="700" letter-spacing="1">${a}</text><text x="${x}" y="${y + 29}" fill="#fff" font-size="23" font-weight="700">${b}</text>`);
    });
    o.push('</g>');
    top = 392;
  }
  o.push(`<text x="${x0}" y="${top + 8}" fill="${C}" font-size="17" font-weight="700" letter-spacing="1">NEAREST</text>`);
  shown.slice(0, Math.floor((BAR_Y - top - 40) / 58)).forEach((p, i) => {
    const y = top + 50 + i * 58;
    const about = [modelName(p), feet(p)].filter(Boolean).join(' ');
    o.push(`<rect x="${x0}" y="${y - 25}" width="4" height="40" fill="${colour(p, 58)}"/><text x="${x0 + 16}" y="${y - 5}" fill="#fff" font-size="20" font-weight="700">${esc(p.flight || p.reg || p.hex.toUpperCase())}</text><text x="${x0 + 16}" y="${y + 15}" fill="#8fa5c0" font-size="16">${esc(about.slice(0, 27))}</text><text x="${W - 28}" y="${y - 5}" fill="#cfe0f2" font-size="19" text-anchor="end">${miles(p.nm)}</text>`);
  });
  return o;
}
