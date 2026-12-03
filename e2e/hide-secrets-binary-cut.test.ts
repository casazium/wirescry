/**
 * Drives the real app with View › Hide Secrets on: a binary WebSocket message cut at 64 KB whose kept
 * part ends with the first 12 characters of a token, a whole one that ends the same way, and one
 * holding the whole token. Then a request teaches the token. The cut one and the one holding it are
 * hidden; the whole one ending with only part of it stays shown. Runs against out/ (npm run build
 * first), with its own data folder.
 */
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { afterAll, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const shots = process.env.WIRESCRY_SHOTS;
const TOKEN = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
const HEAD = TOKEN.slice(0, 12);

function filler(n: number): Buffer {
  // Binary-looking bytes with no long readable runs: every 6th byte a stop.
  const b = randomBytes(n);
  for (let i = 0; i < n; i += 6) b[i] = 0x20;
  return b;
}
const tail = Buffer.from(` see ${HEAD}`, 'latin1');
// Cut: the first 65,536 bytes end with the token's first 12 characters; more follows.
const cutFrame = Buffer.concat([
  filler(65536 - tail.length),
  tail,
  Buffer.from(TOKEN.slice(12) + ' rest'),
  filler(5000),
]);
// Whole: ends with the same 12 characters, but nothing was cut, so it stays shown.
const wholeFrame = Buffer.concat([filler(2000 - tail.length), tail]);
// A control that holds the whole token: hidden as before.
const fullFrame = Buffer.concat([filler(1000), Buffer.from(` key ${TOKEN} `), filler(1000)]);

let app: ElectronApplication;
let page: Page;
let upstream: http.Server;
let userData: string;

afterAll(async () => {
  await app?.close().catch(() => undefined);
  upstream?.close();
  if (userData) await rm(userData, { recursive: true, force: true }).catch(() => undefined);
});

it('hides a cut binary message once a token its cut end starts is learned', async () => {
  upstream = http.createServer((req, res) => {
    res.statusCode = 200;
    res.end('ok');
  });
  const sockets = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) =>
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.send(cutFrame, { binary: true });
      ws.send(wholeFrame, { binary: true });
      ws.send(fullFrame, { binary: true });
    }),
  );
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  userData = await mkdtemp(path.join(os.tmpdir(), 'wirescry-binary-cut-'));
  await writeFile(path.join(userData, 'settings.json'), JSON.stringify({ androidSetup: false }));
  app = await electron.launch({
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), root, `--user-data-dir=${userData}`],
    env: { ...process.env, WIRESCRY_DISABLE_UPDATES: '1' } as Record<string, string>,
    timeout: 60_000,
  });
  page = await app.firstWindow();
  const pill = () => page.getByTestId('proxy-status');
  await expect.poll(async () => (await pill().textContent()) ?? '', { timeout: 60_000 }).toMatch(/^Proxy on/);
  const proxyPort = Number((await pill().textContent())!.split(':').at(-1));

  // Hide Secrets on, from the menu.
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const item = Menu.getApplicationMenu()!.getMenuItemById('hide-secrets')!;
    item.checked = !item.checked;
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined);
  });
  await page.getByRole('button', { name: 'Secrets hidden' }).waitFor();

  // The WebSocket, held open by the client side.
  const socket = net.connect(proxyPort, '127.0.0.1', () =>
    socket.write(
      [
        `GET http://127.0.0.1:${upstreamPort}/socket HTTP/1.1`,
        `Host: 127.0.0.1:${upstreamPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    ),
  );
  socket.on('data', () => undefined);
  const rows = page.getByTestId('exchange-row');
  await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(1);
  await rows.first().click();
  const messages = page.getByTestId('ws-message');
  await expect.poll(() => messages.count(), { timeout: 30_000 }).toBe(3);
  const previews = () => messages.locator('.ws-preview').allInnerTexts();
  const before = await previews();
  expect(before[0]).toMatch(/^Binary, /);
  expect(before[1]).toMatch(/^Binary, /);
  expect(before[2]).toMatch(/^Binary, /);
  if (shots) await page.screenshot({ path: path.join(shots, 'binary-cut-before.png') });

  // Teach the token: a request with it in Authorization.
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: `http://127.0.0.1:${upstreamPort}/probe`,
        headers: { authorization: `Bearer ${TOKEN}` },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      },
    );
    req.on('error', reject);
    req.end();
  });
  await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(2);
  await expect.poll(async () => (await previews())[0], { timeout: 30_000 }).toMatch(/^Hidden/);
  const after = await previews();
  expect(after[0]).toMatch(/^Hidden/);
  expect(after[1]).toMatch(/^Binary, /);
  expect(after[2]).toMatch(/^Hidden/);
  if (shots) await page.screenshot({ path: path.join(shots, 'binary-cut-after.png') });
  // Open the cut one: nothing of the token in the window.
  await messages.first().click();
  const text = await page.locator('.ws').innerText();
  expect(text).not.toContain(HEAD);
  socket.destroy();
}, 120_000);
