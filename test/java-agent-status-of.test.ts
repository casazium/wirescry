/**
 * The Java agent tests' `statusOf`: an agent's status file stays after its program ends, and
 * Windows soon gives its pid to another program, so a file an earlier program left must never be
 * read as the new one's.
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noteStarted, run, statusOf } from './java-agent-helpers';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-status-of-'));
  await mkdir(path.join(dir, 'status'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Writes a status file for `pid` and `id`, last written at `at`. */
async function write(pid: number, id: string, at: number, fields: Record<string, string>): Promise<void> {
  const all: Record<string, string> = {
    protocol: '1',
    agentVersion: '0.1.47',
    route: 'startup',
    id,
    pid: String(pid),
    java: '21.0.5',
    enabled: 'true',
    reason: 'on',
    appliedConfig: '1',
    hooks: '',
    beat: '1',
    ...fields,
  };
  const file = path.join(dir, 'status', `${pid}-${id}.properties`);
  await writeFile(
    file,
    `${Object.entries(all)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\nend=1\n`,
  );
  await utimes(file, at / 1000, at / 1000);
}

const OFF = { enabled: 'false', reason: 'bad-control' };
// Distinct pids per test: noteStarted is kept for the whole file.
const T0 = Date.now() - 60_000;

describe('statusOf', () => {
  it('leaves out a file an earlier program with the same pid wrote, though it sorts first', async () => {
    await write(5001, 'aaaa', T0, {});
    noteStarted(5001, T0 + 1000);
    await write(5001, 'zzzz', T0 + 2000, OFF);
    expect(await statusOf(dir, 5001)).toMatchObject({ id: 'zzzz', enabled: false, reason: 'bad-control' });
  });

  it('finds nothing until the new program writes, not the earlier one’s file', async () => {
    await write(5002, 'aaaa', T0, {});
    noteStarted(5002, T0 + 1000);
    expect(await statusOf(dir, 5002)).toBeUndefined();
    await write(5002, 'bbbb', T0 + 1500, OFF);
    expect(await statusOf(dir, 5002)).toMatchObject({ id: 'bbbb', reason: 'bad-control' });
  });

  it('counts a file written at the moment the program started', async () => {
    noteStarted(5003, T0 + 1000);
    await write(5003, 'cccc', T0 + 1000, {});
    expect(await statusOf(dir, 5003)).toMatchObject({ id: 'cccc' });
  });

  it('takes the latest written of the files left, whatever their names', async () => {
    noteStarted(5004, T0);
    await write(5004, 'zzzz', T0 + 1000, OFF);
    await write(5004, 'aaaa', T0 + 2000, {});
    expect(await statusOf(dir, 5004)).toMatchObject({ id: 'aaaa', reason: 'on' });
  });

  it('takes the latest written for a pid not started here', async () => {
    await write(5005, 'aaaa', T0, {});
    await write(5005, 'zzzz', T0 + 1000, OFF);
    expect(await statusOf(dir, 5005)).toMatchObject({ id: 'zzzz' });
  });

  it('reads only its own pid, and nothing for none', async () => {
    noteStarted(5006, T0);
    await write(5007, 'aaaa', T0 + 1000, {});
    expect(await statusOf(dir, 5006)).toBeUndefined();
    expect(await statusOf(dir, undefined)).toBeUndefined();
    expect(await statusOf(dir, 5007)).toMatchObject({ id: 'aaaa' });
  });

  it('knows when a program `run` started', async () => {
    const r = run(process.execPath, ['-e', '0']);
    const pid = r.child.pid!;
    await r.exit;
    // A file from before it started is an earlier program's.
    await write(pid, 'aaaa', Date.now() - 30_000, {});
    expect(await statusOf(dir, pid)).toBeUndefined();
    await write(pid, 'bbbb', Date.now() + 1000, OFF);
    expect(await statusOf(dir, pid)).toMatchObject({ id: 'bbbb' });
  });
});
