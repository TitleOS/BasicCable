import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-http-'));
process.env.ADMIN_PASSWORD = 'correct horse';
delete process.env.TRUST_PROXY;
delete process.env.BASE_URL;
const { config, redact } = await import('../src/config.js');
const { sameOrigin, trustedHost, authorize, baseUrl, clientIp, sendFile, _resetAuthFailures } = await import('../src/http.js');

test('log lines keep a URL\'s host and lose its path, query and credentials', () => {
  assert.equal(redact('HTTP 500 for https://addon.example/realdebrid=SECRETKEY/stream/series/tt1.json'), 'HTTP 500 for https://addon.example/…');
  assert.equal(redact('https://cdn.example/dl/abc?token=XYZ: Server returned 403 Forbidden'), 'https://cdn.example/…: Server returned 403 Forbidden');
  assert.equal(redact('fetch http://user:pass@host.example:8080/x failed'), 'fetch http://host.example:8080/… failed');
  assert.equal(redact('listening on http://0.0.0.0:7000'), 'listening on http://0.0.0.0:7000');
  assert.equal(redact('"https://a.example/k" and \'https://b.example?key=1\''), '"https://a.example/…" and \'https://b.example/…\'');
});

test('only pages Basic Cable served may call the admin API from a browser', () => {
  const req = (origin, host = 'tv.lan:7000', extra = {}) => ({ headers: { host, ...(origin ? { origin } : {}), ...extra } });
  assert.equal(sameOrigin(req(null)), true, 'no Origin: curl, MCP clients, Stremio');
  assert.equal(sameOrigin(req('http://tv.lan:7000')), true);
  assert.equal(sameOrigin(req('https://evil.example')), false);
  assert.equal(sameOrigin(req('http://tv.lan:7001')), false, 'another port is another origin');
  assert.equal(sameOrigin(req('null')), false, 'sandboxed pages and file:// send "null"');
  // A proxy that rewrites Host: the forwarded host only counts with TRUST_PROXY.
  assert.equal(sameOrigin(req('https://tv.example.com', 'basiccable:7000', { 'x-forwarded-host': 'tv.example.com' })), false);
});

test('without a password, only host names an outside website cannot point at us reach the admin API', () => {
  const req = (host) => ({ headers: host ? { host } : {} });
  for (const ok of ['10.0.1.13:25377', '192.168.1.50', '[::1]:7000', '[fd00::5]:7000', 'localhost:7000', 'graygoo:7000',
    'tv.lan', 'tv.lcars.lan:7000', 'nas.local', 'box.home.arpa', 'basiccable.internal', 'tv.lan.', undefined]) {
    assert.equal(trustedHost(req(ok)), true, ok);
  }
  for (const bad of ['evil.example:7000', 'attacker.com', '10.0.1.13.nip.io', 'lan.evil.example', 'local.example.com']) {
    assert.equal(trustedHost(req(bad)), false, bad);
  }
});

test('wrong passwords lock an IP out for a while; a missing password does not count', () => {
  _resetAuthFailures();
  const basic = (pw) => `Basic ${Buffer.from(`any:${pw}`).toString('base64')}`;
  const req = (ip, authorization) => ({ headers: authorization ? { authorization } : {}, socket: { remoteAddress: ip } });
  const t0 = 1_000_000;
  for (let i = 0; i < 20; i++) assert.equal(authorize(req('10.0.0.9'), t0).result, 'denied', 'no credentials yet');
  for (let i = 0; i < 9; i++) assert.equal(authorize(req('10.0.0.9', basic('guess' + i)), t0 + i).result, 'denied');
  const locked = authorize(req('10.0.0.9', basic('guess9')), t0 + 10);
  assert.equal(locked.result, 'locked');
  assert.ok(locked.justLocked);
  assert.equal(authorize(req('10.0.0.9', basic('correct horse')), t0 + 60_000).result, 'locked', 'even the right password waits');
  assert.equal(authorize(req('10.0.0.10', `Bearer correct horse`), t0 + 60_000).result, 'ok', 'other IPs are unaffected');
  assert.equal(authorize(req('10.0.0.9', basic('correct horse')), t0 + 16 * 60_000).result, 'ok', 'lockout expires');
  // Failures spread out over more than the window never add up to a lockout.
  for (let i = 0; i < 30; i++) assert.equal(authorize(req('10.0.0.11', basic('x')), t0 + i * 2 * 60_000).result, 'denied');
});

test('forwarded host and protocol are only used with TRUST_PROXY', () => {
  const req = { headers: { host: '10.0.1.13:25377', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' }, socket: {} };
  assert.equal(baseUrl(req), 'http://10.0.1.13:25377');
});

test('behind a proxy, the viewer is the address the proxy added, not one the client made up', () => {
  const req = (fwd) => ({ headers: fwd ? { 'x-forwarded-for': fwd } : {}, socket: { remoteAddress: '::ffff:10.0.0.2' } });
  const was = config.trustProxy;
  try {
    config.trustProxy = 0;
    assert.equal(clientIp(req('1.2.3.4')), '10.0.0.2', 'ignored without TRUST_PROXY');
    config.trustProxy = 1;
    assert.equal(clientIp(req('203.0.113.9')), '203.0.113.9');
    assert.equal(clientIp(req('1.2.3.4, 203.0.113.9')), '203.0.113.9');
    assert.equal(clientIp(req(null)), '10.0.0.2');
    config.trustProxy = 2; // e.g. a CDN in front of nginx
    assert.equal(clientIp(req('1.2.3.4, 203.0.113.9, 172.70.0.1')), '203.0.113.9');
    assert.equal(clientIp(req('203.0.113.9')), '203.0.113.9', 'fewer addresses than proxies');
  } finally {
    config.trustProxy = was;
  }
});

test('sending a file: closed when the player hangs up, and a file that just went away harms nothing', async () => {
  const http = await import('node:http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-send-'));
  const big = path.join(dir, 'big.ts');
  fs.writeFileSync(big, Buffer.alloc(20e6));
  const opened = [];
  const real = fs.createReadStream;
  fs.createReadStream = (...a) => { const s = real(...a); opened.push(s); return s; };
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    sendFile(res, req.url === '/big' ? big : path.join(dir, 'gone.ts'), req.url === '/part' ? { start: 0, end: 9 } : undefined);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (p, on) => new Promise((r) => { const q = http.get(`http://127.0.0.1:${server.address().port}${p}`, (res) => { res.on('error', () => {}); on(q, res); }); q.on('error', () => {}); q.on('close', r); });
  try {
    for (let i = 0; i < 5; i++) await get('/big', (q, res) => res.once('data', () => q.destroy()));
    await get('/gone', (q, res) => res.resume());
    for (let i = 0; i < 40 && opened.some((s) => !s.closed); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(opened.length, 6);
    assert.equal(opened.filter((s) => !s.closed).length, 0, 'nothing is left open');
  } finally {
    fs.createReadStream = real;
    server.closeAllConnections();
    server.close();
  }
});
