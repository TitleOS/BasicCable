import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Send one raw request line and resolve to the status line of the answer ('' when the connection just closed). */
const raw = (port, line) => new Promise((resolve) => {
  let out = '';
  const s = net.connect(port, '127.0.0.1', () => s.write(`${line} HTTP/1.1\r\nHost: tv.lan\r\nConnection: close\r\n\r\n`));
  s.on('data', (d) => { out += d; });
  s.on('error', () => {});
  s.on('close', () => resolve(out.split('\r\n')[0]));
});

test('a request with an unreadable address is refused and the server stays up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-server-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
    env: { ...process.env, DATA_DIR: dir, HLS_DIR: path.join(dir, 'hls'), PORT: String(port), HOST: '127.0.0.1', ADMIN_PASSWORD: 'x' }, stdio: 'ignore',
  });
  const exited = new Promise((r) => child.once('exit', r));
  try {
    for (let i = 0; i < 100 && !/200/.test(await raw(port, 'GET /health')); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(await raw(port, 'GET //'), /^HTTP\/1\.1 400/);
    assert.match(await raw(port, 'GET http://[/'), /^HTTP\/1\.1 400/);
    assert.match(await raw(port, 'GET /health'), /^HTTP\/1\.1 200/);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
    await exited;
  }
});
