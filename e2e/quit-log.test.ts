/**
 * Quitting writes how long each step took to the log, so a slow quit shows where the time went.
 * Runs against out/ (npm run build first), as the smoke test does. On Linux, run under xvfb-run.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication } from 'playwright-core';
import { afterAll, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
let app: ElectronApplication | undefined;
let userData: string | undefined;

afterAll(async () => {
  await app?.close().catch(() => undefined);
  if (userData) await rm(userData, { recursive: true, force: true }).catch(() => undefined);
});

it('logs each step of quitting with its time, and nothing of it before', async () => {
  userData = await mkdtemp(path.join(os.tmpdir(), 'wirescry-quit-log-'));
  await writeFile(path.join(userData, 'settings.json'), JSON.stringify({ androidSetup: false }));
  app = await electron.launch({
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), root, `--user-data-dir=${userData}`],
    env: { ...process.env, WIRESCRY_DISABLE_UPDATES: '1' } as Record<string, string>,
    timeout: 60_000,
  });
  const out: string[] = [];
  app.process().stdout?.on('data', (chunk: Buffer) => out.push(...String(chunk).split('\n')));
  const page = await app.firstWindow();
  await expect
    .poll(() => page.getByTestId('proxy-status').textContent(), { timeout: 60_000 })
    .toMatch(/:\d+$/);
  // Running: no quit lines.
  expect(out.filter((line) => line.startsWith('Quit:'))).toEqual([]);

  const exited = new Promise<void>((resolve) => app!.process().once('exit', () => resolve()));
  await app.close();
  await exited;
  app = undefined;
  const quit = out.filter((line) => line.startsWith('Quit:'));
  expect(quit.map((line) => line.replace(/\d+ ms$/, 'N ms'))).toEqual([
    'Quit: started',
    'Quit: backend stopped after N ms',
    'Quit: scratch files cleared after N ms',
    'Quit: handing over to Electron after N ms',
  ]);
  // Each step after the one before, and the backend stopped when asked: well within its 3 s.
  const times = quit.slice(1).map((line) => Number(/(\d+) ms$/.exec(line)![1]));
  expect(times).toEqual([...times].sort((a, b) => a - b));
  expect(times[0]).toBeLessThan(3000);
  expect(out.some((line) => line.includes("didn't stop within"))).toBe(false);
}, 120_000);
