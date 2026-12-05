/**
 * scripts/warm-jdks.mjs: reads every file of each JDK the Java agent's tests run on, once, before
 * them on Windows CI (where slow first reads are the suspected cause of stalls), and logs how long
 * each took.
 */
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { homeOf, readAll, targetsFrom, warm } from '../scripts/warm-jdks.mjs';

const script = path.join(import.meta.dirname, '..', 'scripts', 'warm-jdks.mjs');
const exe = process.platform === 'win32' ? 'java.exe' : 'java';
const MB = 1024 * 1024;

let work: string;

beforeEach(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), 'warm-jdks-'));
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/** A JDK-shaped folder: bin/java, lib/modules of `modulesBytes`, and a file two folders down. */
async function fakeJdk(name: string, modulesBytes = 2.5 * MB) {
  const home = path.join(work, name);
  await mkdir(path.join(home, 'bin'), { recursive: true });
  await mkdir(path.join(home, 'lib', 'server'), { recursive: true });
  await writeFile(path.join(home, 'bin', exe), 'x'.repeat(10));
  // Over two of the script's 1 MB reads, and not a whole number of them.
  await writeFile(path.join(home, 'lib', 'modules'), Buffer.alloc(modulesBytes, 1));
  await writeFile(path.join(home, 'lib', 'server', 'jvm.cfg'), 'y'.repeat(7));
  return { home, java: path.join(home, 'bin', exe), bytes: 10 + modulesBytes + 7 };
}

/** A clock that moves `step` ms each time it's read. */
const ticking = (step: number) => {
  let t = 0;
  return () => (t += step);
};

describe('reading a JDK once', () => {
  it('reads every file under the JDK to its end, in every folder', async () => {
    const jdk = await fakeJdk('jdk-11');
    expect(await readAll(jdk.home)).toEqual({ files: 3, bytes: jdk.bytes, unreadable: 0 });
  });

  it('reads a file of exactly one chunk, and an empty one', async () => {
    const home = path.join(work, 'jdk');
    await mkdir(home);
    await writeFile(path.join(home, 'one'), Buffer.alloc(MB, 2));
    await writeFile(path.join(home, 'empty'), '');
    expect(await readAll(home)).toEqual({ files: 2, bytes: MB, unreadable: 0 });
  });

  it.skipIf(process.platform === 'win32')(
    'doesn’t follow a link out of the JDK, to a file or a folder',
    async () => {
      const jdk = await fakeJdk('jdk-11');
      const outside = path.join(work, 'outside');
      await writeFile(outside, Buffer.alloc(3 * MB));
      await symlink(outside, path.join(jdk.home, 'lib', 'link'));
      const folder = path.join(work, 'outside-folder');
      await mkdir(folder);
      await writeFile(path.join(folder, 'big'), Buffer.alloc(3 * MB));
      await symlink(folder, path.join(jdk.home, 'lib', 'folder-link'));
      expect(await readAll(jdk.home)).toEqual({ files: 3, bytes: jdk.bytes, unreadable: 0 });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'counts a file it can’t read, and reads the rest',
    async () => {
      const jdk = await fakeJdk('jdk-11');
      const locked = path.join(jdk.home, 'lib', 'locked');
      await writeFile(locked, 'secret');
      await chmod(locked, 0o000);
      expect(await readAll(jdk.home)).toEqual({ files: 3, bytes: jdk.bytes, unreadable: 1 });
    },
  );

  it('rejects for a JDK folder that isn’t there', async () => {
    await expect(readAll(path.join(work, 'missing'))).rejects.toThrow(/ENOENT/);
  });
});

describe('warming each JDK', () => {
  it('logs one line for each JDK, in order: its folder, files, size and time', async () => {
    const a = await fakeJdk('jdk-8', 1.25 * MB);
    const b = await fakeJdk('jdk-11', 7 * MB);
    const lines: string[] = [];
    await warm([a.java, b.java], (line) => lines.push(line), ticking(1500));
    expect(lines).toEqual([`${a.home}: 3 files, 1 MB in 1.5 s`, `${b.home}: 3 files, 7 MB in 1.5 s`]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'says how many files it couldn’t read',
    async () => {
      const jdk = await fakeJdk('jdk-11');
      const locked = path.join(jdk.home, 'lib', 'locked');
      await writeFile(locked, 'secret');
      await chmod(locked, 0o000);
      const lines: string[] = [];
      await warm([jdk.java], (line) => lines.push(line), ticking(0));
      expect(lines).toEqual([`${jdk.home}: 3 files, 3 MB in 0.0 s; 1 unreadable`]);
    },
  );

  it('carries on past a JDK it can’t read, and never throws', async () => {
    const jdk = await fakeJdk('jdk-17');
    const missing = path.join(work, 'missing', 'bin', exe);
    const lines: string[] = [];
    await expect(warm([missing, jdk.java], (line) => lines.push(line), ticking(0))).resolves.toBeUndefined();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^${escape(path.join(work, 'missing'))}: not read \\(ENOENT`));
    expect(lines[1]).toBe(`${jdk.home}: 3 files, 3 MB in 0.0 s`);
  });

  it('finds the JDK two folders above java, and the javas as the tests do', () => {
    expect(homeOf(path.join('/opt', 'jdk-11', 'bin', 'java'))).toBe(path.join('/opt', 'jdk-11'));
    const a = path.join(work, 'a', 'bin', exe);
    const b = path.join(work, 'b', 'bin', exe);
    expect(targetsFrom({ WIRESCRY_JAVA_TARGETS: [a, '', b].join(path.delimiter) })).toEqual([a, b]);
    expect(targetsFrom({ WIRESCRY_JAVA_TARGETS: '' })).toEqual([]);
    expect(targetsFrom({})).toEqual([]);
  });
});

describe('the script as CI runs it', () => {
  const runScript = (targets: string | undefined) => {
    const env = { ...process.env };
    delete env.WIRESCRY_JAVA_TARGETS;
    if (targets !== undefined) env.WIRESCRY_JAVA_TARGETS = targets;
    return spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  };

  it('reads each JDK in WIRESCRY_JAVA_TARGETS and exits 0', async () => {
    const a = await fakeJdk('jdk-8');
    const b = await fakeJdk('jdk-11');
    const r = runScript([a.java, b.java].join(path.delimiter));
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^${escape(a.home)}: 3 files, 3 MB in \\d+\\.\\d s$`));
    expect(lines[1]).toMatch(new RegExp(`^${escape(b.home)}: 3 files, 3 MB in \\d+\\.\\d s$`));
  });

  it('exits 0 when a JDK is missing, saying so', () => {
    const r = runScript(path.join(work, 'missing', 'bin', exe));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/: not read \(ENOENT/);
  });

  it('reads nothing when imported, only when run', async () => {
    const jdk = await fakeJdk('jdk-11');
    const env = { ...process.env, WIRESCRY_JAVA_TARGETS: jdk.java };
    const r = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)})`],
      { env, encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('says so and exits 0 with no JDKs named', () => {
    const r = runScript(undefined);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('No JDKs in WIRESCRY_JAVA_TARGETS.\n');
  });
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
