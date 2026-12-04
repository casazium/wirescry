/**
 * docs/windows-runner-start.ps1, which the Windows test PC's scheduled task runs as runner at
 * sign-in and every 10 minutes (docs/WINDOWS-TEST-PC.md): it starts Docker Desktop and the
 * GitHub runner when they aren't running, and nothing else. Run with PowerShell on Windows CI,
 * against stand-ins in a temporary folder: copies of cmd.exe named as Docker Desktop and the
 * runner's listener, which wait on their input until stopped.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.join(import.meta.dirname, '..', 'docs', 'windows-runner-start.ps1');
const cmd = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');

let root = '';
let runnerDir = '';
let docker = '';
let paused = '';
let log = '';
const children: ChildProcess[] = [];

/** A runner folder whose run.cmd notes each start, then waits as a listener would. */
function makeRunner(dir: string): void {
  mkdirSync(path.join(dir, 'bin'), { recursive: true });
  copyFileSync(cmd, path.join(dir, 'bin', 'Runner.Listener.exe'));
  copyFileSync(cmd, path.join(dir, 'bin', 'wait.exe'));
  writeFileSync(
    path.join(dir, 'run.cmd'),
    '@echo off\r\necho started>>"%~dp0started.txt"\r\n"%~dp0bin\\wait.exe"\r\n',
  );
}

beforeEach(() => {
  // The long form: the temporary folder can be named in its short form (RUNNER~1), and Windows
  // gives processes' paths in the long one.
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'runner-start-')));
  runnerDir = path.join(root, 'actions-runner');
  makeRunner(runnerDir);
  mkdirSync(path.join(root, 'Docker'));
  docker = path.join(root, 'Docker', 'Docker Desktop.exe');
  copyFileSync(cmd, docker);
  paused = path.join(root, 'paused');
  log = path.join(root, 'start.log');
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  // Everything the script started runs from the temporary folder or names it.
  spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.ExecutablePath -like '${root}\\*' -or $_.CommandLine -like '*${root}\\*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ],
    { timeout: 60_000 },
  );
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

function start(options: { docker?: string; runnerDir?: string } = {}): {
  code: number | null;
  out: string;
} {
  const result = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      script,
      '-RunnerDir',
      options.runnerDir ?? runnerDir,
      '-Docker',
      options.docker ?? docker,
      '-Paused',
      paused,
      '-Log',
      log,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

const notes = (): string[] =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.replace(/^\S+ \S+ /, ''))
    : [];

const starts = (dir = runnerDir): number => {
  const file = path.join(dir, 'started.txt');
  return existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length : 0;
};

/** Running processes from the temporary folder, as paths relative to it. */
function running(): string[] {
  const result = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${root}\\*' } | ForEach-Object { $_.ExecutablePath }`,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  return result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((p) => path.relative(root, p))
    .sort();
}

async function until(check: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
}

/** Starts an exe that waits on its input, as a running listener or Docker Desktop. */
function waiting(exe: string): void {
  children.push(spawn(exe, [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }));
}

const LISTENER = path.join('actions-runner', 'bin', 'Runner.Listener.exe');
const WAIT = path.join('actions-runner', 'bin', 'wait.exe');
const DOCKER = path.join('Docker', 'Docker Desktop.exe');

describe.runIf(process.platform === 'win32')('The Windows test PC runner start', () => {
  it('starts Docker Desktop and the runner when neither is running, and notes both', async () => {
    expect(start()).toMatchObject({ code: 0 });
    await until(() => starts() === 1 && running().length === 2);
    expect(starts()).toBe(1);
    expect(running()).toEqual([DOCKER, WAIT].sort());
    expect(notes()).toEqual(['started Docker Desktop', 'started the runner']);
  }, 120_000);

  it('starts nothing more when run again while both are running', async () => {
    start();
    await until(() => starts() === 1 && running().length === 2);
    expect(start()).toMatchObject({ code: 0 });
    await new Promise((r) => setTimeout(r, 3000));
    expect(starts()).toBe(1);
    expect(running()).toEqual([DOCKER, WAIT].sort());
    expect(notes()).toHaveLength(2);
  }, 120_000);

  it('starts nothing while paused, and notes nothing', async () => {
    writeFileSync(paused, '');
    expect(start()).toMatchObject({ code: 0 });
    await new Promise((r) => setTimeout(r, 3000));
    expect(starts()).toBe(0);
    expect(running()).toEqual([]);
    expect(existsSync(log)).toBe(false);
  }, 120_000);

  it('still starts the runner when Docker Desktop is missing, and notes where it looked', async () => {
    const missing = path.join(root, 'nowhere', 'Docker Desktop.exe');
    expect(start({ docker: missing })).toMatchObject({ code: 0 });
    await until(() => starts() === 1);
    expect(starts()).toBe(1);
    expect(notes()).toEqual([`Docker Desktop not found at ${missing}`, 'started the runner']);
  }, 120_000);

  it('leaves a running listener and a running Docker Desktop alone', async () => {
    waiting(path.join(runnerDir, 'bin', 'Runner.Listener.exe'));
    waiting(docker);
    await until(() => running().length === 2);
    expect(start()).toMatchObject({ code: 0 });
    await new Promise((r) => setTimeout(r, 3000));
    expect(starts()).toBe(0);
    expect(running()).toEqual([DOCKER, LISTENER].sort());
    expect(existsSync(log)).toBe(false);
  }, 120_000);

  it('starts the runner when only another runner’s listener or run.cmd is running', async () => {
    const other = path.join(root, 'other-runner');
    makeRunner(other);
    waiting(path.join(other, 'bin', 'Runner.Listener.exe'));
    children.push(spawn(cmd, ['/c', path.join(other, 'run.cmd')], { stdio: 'pipe', windowsHide: true }));
    await until(() => starts(other) === 1);
    expect(starts(other)).toBe(1);
    expect(start({ docker: path.join(root, 'nowhere.exe') })).toMatchObject({ code: 0 });
    await until(() => starts() === 1);
    expect(starts()).toBe(1);
    expect(notes()).toContain('started the runner');
  }, 120_000);

  it('starts Docker Desktop when only another folder’s Docker Desktop.exe is running', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);
    copyFileSync(cmd, path.join(elsewhere, 'Docker Desktop.exe'));
    waiting(path.join(elsewhere, 'Docker Desktop.exe'));
    await until(() => running().length === 1);
    expect(start()).toMatchObject({ code: 0 });
    await until(() => running().includes(DOCKER));
    expect(running()).toContain(DOCKER);
    expect(notes()).toContain('started Docker Desktop');
  }, 120_000);

  it('notes a start that failed as failed, not as started', async () => {
    const broken = path.join(root, 'Docker', 'Broken.exe');
    writeFileSync(broken, 'not a program');
    expect(start({ docker: broken })).toMatchObject({ code: 0 });
    await until(() => starts() === 1);
    const [dockerNote, runnerNote] = notes();
    expect(dockerNote).toMatch(/^couldn't start Docker Desktop: /);
    expect(runnerNote).toBe('started the runner');
    expect(notes()).not.toContain('started Docker Desktop');
  }, 120_000);

  it('knows its runner when the folder is given with a trailing backslash', async () => {
    // Only its listener is running, so only the listener check can see it.
    waiting(path.join(runnerDir, 'bin', 'Runner.Listener.exe'));
    await until(() => running().length === 1);
    expect(start({ runnerDir: `${runnerDir}\\`, docker: path.join(root, 'nowhere.exe') })).toMatchObject({
      code: 0,
    });
    await new Promise((r) => setTimeout(r, 3000));
    expect(starts()).toBe(0);
    expect(running()).toEqual([LISTENER]);
    expect(notes()).not.toContain('started the runner');
  }, 120_000);
});
