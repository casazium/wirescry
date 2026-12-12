/**
 * Wirescry's Java agent (native/java-agent) in real JVMs: loaded at startup and attached, with the
 * control and status files (src/backend/java/agent-files.ts) as Wirescry writes and reads them.
 *
 * What it needs to run: see test/java-agent-helpers.ts.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateCACertificate } from 'mockttp';
import { describe, expect, it } from 'vitest';
import { buildJavaAgent } from '../scripts/build-java-agent.mjs';
import { caSha256, readStatuses, writeWhole } from '../src/backend/java/agent-files';
import {
  agentFolder,
  attacher,
  buildJava,
  compileJava,
  expectAttached,
  javac,
  javas,
  majorOf,
  newId,
  posix,
  run,
  setUpJavaAgentTests,
  shared,
  statusOf,
  track,
  type Run,
  waitForOutput,
} from './java-agent-helpers';

/** The agent reports the version it was built as: package.json's. */
const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));

const PROBE = `
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
public class Probe {
  public static void main(String[] args) throws Exception {
    System.out.println("started");
    // Asked with "watch=<folder>": prints "status seen" when this program's status first shows there
    // (named <pid>-<id>.properties; earlier programs' stay). Only looks for the file, never opens it
    // (on Windows, that could hold up its rename). With "until-status" too, the program ends once it
    // has seen it, and waits at most its usual time for it.
    final CountDownLatch seen = new CountDownLatch(1);
    // "<pid>@<host>" on every JVM from 8 on.
    final String mine = java.lang.management.ManagementFactory.getRuntimeMXBean().getName().split("@")[0] + "-";
    // Asked with "status-at-main=<folder>": whether this program's status is there as main starts,
    // and the JVM's age just after looking (an upper bound on how long the agent had run then).
    for (String arg : args) {
      if (!arg.startsWith("status-at-main=")) continue;
      File[] files = new File(arg.substring("status-at-main=".length())).listFiles();
      long uptime = java.lang.management.ManagementFactory.getRuntimeMXBean().getUptime();
      boolean found = false;
      if (files != null) {
        for (File f : files) {
          if (f.getName().startsWith(mine) && f.getName().endsWith(".properties")) found = true;
        }
      }
      System.out.println((found ? "status at main" : "no status at main") + " after " + uptime + " ms");
    }
    for (String arg : args) {
      if (!arg.startsWith("watch=")) continue;
      final File folder = new File(arg.substring("watch=".length()));
      Thread watch = new Thread(() -> {
        try {
          while (true) {
            File[] files = folder.listFiles();
            if (files != null) {
              for (File f : files) {
                if (f.getName().startsWith(mine) && f.getName().endsWith(".properties")) {
                  System.out.println("status seen");
                  seen.countDown();
                  return;
                }
              }
            }
            Thread.sleep(10);
          }
        } catch (InterruptedException e) {
          // The program is ending.
        }
      });
      watch.setDaemon(true);
      watch.start();
    }
    // Programs dump their system properties; the agent must leave nothing there that breaks it.
    System.getProperties().list(new PrintStream(new ByteArrayOutputStream()));
    System.getProperties().store(new ByteArrayOutputStream(), null);
    long ms = Long.parseLong(args[0]);
    if (Arrays.asList(args).contains("until-status")) seen.await(ms, TimeUnit.MILLISECONDS);
    else Thread.sleep(ms);
    // Asked with "threads": the agent's own threads, as the JVM runs them.
    if (Arrays.asList(args).contains("threads")) {
      for (Thread t : Thread.getAllStackTraces().keySet()) {
        if (t.getName().startsWith("wirescry-")) {
          System.out.println("thread " + t.getName() + " priority " + t.getPriority() + " daemon " + t.isDaemon());
        }
      }
    }
    System.out.println("done");
  }
}
`;

let progDir: string;

setUpJavaAgentTests(async () => {
  progDir = path.join(shared.work, 'prog');
  await writeFile(path.join(shared.work, 'Probe.java'), PROBE);
  // Compiled for Java 8, so every target runs it.
  compileJava(8, progDir, [path.join(shared.work, 'Probe.java')]);
});

const probe = (java: string, ms: number, extra: string[] = [], programArgs: string[] = []) =>
  run(java, [...extra, '-cp', progDir, 'Probe', String(ms), ...programArgs]);

/** Waits until the program has printed "started", so it's running main. */
async function started(r: Run) {
  await waitForOutput(r, 'started', 10_000);
}

/**
 * How long a program runs whose agent a test watches while it runs: far past the test, which
 * afterEach ends it after. A program of a few seconds could end first on a busy machine, and the
 * agent then never got to what the test waited for.
 */
const OUTLIVES_TEST = 120_000;

/**
 * How long to wait for a status to show a change: the agent's next read, a second on, and its write.
 * A busy machine can take several seconds over both.
 */
const SEEN = { timeout: 15_000 };

/** Fails unless `r` is still running, so what the test saw came from a running program. */
function expectStillRunning(r: Run) {
  expect({ exitCode: r.child.exitCode, signal: r.child.signalCode }, r.stdout()).toEqual({
    exitCode: null,
    signal: null,
  });
}

/**
 * Program arguments that end it once its first status shows in the agent's folder, rather than
 * after a set time that a busy machine could take before the status comes.
 */
const untilStatus = (agent: { dir: string }) => [`watch=${path.join(agent.dir, 'status')}`, 'until-status'];

/**
 * The longest a program that must show no status runs: well under the minute the longest delay a
 * control file can ask for. The agent counts that minute from its own start, before main, and
 * writes on a 1 s poll; the program counts from main. 15 s leaves room for a slow start.
 */
const NO_STATUS_MAX = 45_000;

/**
 * How long a program that must show no status runs: at least `least`, and at least twice as long
 * as one here, now, takes to show its first status (with `reason`) when started with `control`'s
 * agent folder (at most NO_STATUS_MAX). So a busy machine can't end it before a status would have
 * come. `control` must be set as the broken case would act had it loaded: with the same delay
 * before its first status. Its status coming, with that reason, also shows that what the test
 * breaks works when it isn't broken. With a control slower than about 22 s the cap leaves less
 * than twice its time: the test then proves less, rather than failing a correct agent.
 */
async function noStatusLength(
  java: string,
  least: number,
  control: { dir: string; stub: string },
  reason: string,
): Promise<number> {
  const begin = performance.now();
  const r = probe(java, 30_000, [`-javaagent:${control.stub}`], untilStatus(control));
  expect(await r.exit).toBe(0);
  const took = Math.ceil(performance.now() - begin);
  await r.closed; // all its output read
  expect(r.stdout(), 'no status within 30 s').toContain(`status seen${os.EOL}`);
  // 'wirescry-gone' here means a start of over 20 s: the control file read as stale, as at any
  // agent's first read. Not this test's fault, though it fails it.
  expect(await statusOf(control.dir, r.child.pid), 'the control program’s status').toMatchObject({ reason });
  return Math.min(NO_STATUS_MAX, Math.max(least, 2 * took));
}

describe.skipIf(!buildJava)('the Java agent', () => {
  it('builds the same jars from the same sources, on one machine', async () => {
    const again = await buildJavaAgent(path.join(shared.work, 'build-again'));
    expect(again.impl.sha256).toBe(shared.built.impl.sha256);
    expect(again.weaver.sha256).toBe(shared.built.weaver.sha256);
  }, 120_000);

  it('decides whether Wirescry is alive by the rules, with a fake process table', () => {
    const out = path.join(shared.work, 'liveness-check');
    const compiled = spawnSync(
      javac!,
      [
        '--release',
        '8',
        '-Xlint:-options',
        '-cp',
        shared.built.impl.file,
        '-d',
        out,
        path.join(import.meta.dirname, 'java', 'LivenessCheck.java'),
      ],
      { encoding: 'utf8' },
    );
    expect(compiled.stderr).toBe('');
    const result = spawnSync(
      buildJava!,
      ['-cp', [shared.built.impl.file, out].join(path.delimiter), 'com.wirescry.agent.impl.LivenessCheck'],
      { encoding: 'utf8' },
    );
    expect(result.stdout).not.toContain('FAIL');
    expect(result.stdout.match(/^ok /gm)).toHaveLength(18);
    expect(result.status).toBe(0);
  });

  // A cold Windows runner can take several seconds each to compile, make a CA and start Java.
  it(
    'reads a CA that could not be used again after a short wait, not only when it changes',
    { timeout: 120_000 },
    async () => {
      const out = path.join(shared.work, 'trust-check');
      const compiled = spawnSync(
        javac!,
        [
          '--release',
          '8',
          '-Xlint:-options',
          '-cp',
          shared.built.impl.file,
          '-d',
          out,
          path.join(import.meta.dirname, 'java', 'TrustCheck.java'),
        ],
        { encoding: 'utf8' },
      );
      expect(compiled.stderr).toBe('');
      const work = path.join(shared.work, `trust-check-${process.pid}-${Date.now()}`);
      await mkdir(work, { recursive: true, mode: 0o700 });
      const { cert } = await generateCACertificate({ subject: { commonName: 'Trust check CA' } });
      const pem = path.join(work, 'ca.pem');
      await writeFile(pem, cert, { mode: 0o600 });
      const cases = path.join(work, 'cases');
      await mkdir(cases, { mode: 0o700 });
      const result = spawnSync(
        buildJava!,
        [
          '-Dwirescry.agent.test.trustRetryMs=1000',
          '-cp',
          [shared.built.impl.file, shared.built.stub.file, out].join(path.delimiter),
          'com.wirescry.agent.impl.TrustCheck',
          pem,
          caSha256(cert),
          cases,
        ],
        // Its waits add up to about 3 s: a minute means it hangs.
        { encoding: 'utf8', timeout: 60_000 },
      );
      const report = result.stdout + result.stderr;
      expect(result.stdout, report).not.toContain('FAIL');
      const oks = result.stdout.match(/^ok /gm)?.length ?? 0;
      const skips = result.stdout.match(/^skip /gm)?.length ?? 0;
      // Ten cases, each passed or skipped. As root a file can't be made unreadable, so five are
      // skipped; on a slow machine a timing case or two may be.
      expect(oks + skips, report).toBe(10);
      expect(skips, report).toBeLessThanOrEqual(process.getuid?.() === 0 ? 5 : 2);
      expect(result.status, report).toBe(0);
    },
  );

  for (const java of javas) {
    const major = majorOf(java);
    describe(`on Java ${major}`, () => {
      it(
        'starts with the program and reports its status',
        // Up to 30 s for the first status: a loaded Windows runner has taken over 5 s past main.
        { timeout: 60_000 },
        async () => {
          const agent = await agentFolder();
          // The settings ask for a status at once (statusDelayMs 0): it comes at the control thread's
          // first read, a second in. The program ends when it sees it. How soon isn't checked: a
          // loaded runner has taken over 5 s. The next test shows a long delay is followed.
          const r = probe(
            java,
            30_000,
            [`-javaagent:${agent.stub}`],
            [`watch=${path.join(agent.dir, 'status')}`, 'until-status'],
          );
          expect(await r.exit).toBe(0);
          await r.closed; // all its output read
          expect(r.stdout(), 'no status within 30 s').toBe(
            `started${os.EOL}status seen${os.EOL}done${os.EOL}`,
          );
          expect(r.stderr()).toBe('');
          expect(await statusOf(agent.dir, r.child.pid)).toMatchObject({
            route: 'startup',
            enabled: true,
            reason: 'on',
            appliedConfig: 1,
            port: 8000,
            agentVersion: version,
          });
        },
      );

      it('waits as long as its settings ask before the first status', async () => {
        // The most the settings allow: no status can come before a minute, however slow the machine.
        // An agent that wrote at once shows one a second in; one that kept its 5 s default, about
        // 5 s in. Either shows during this program, timed by one with the default.
        const long = await noStatusLength(
          java,
          10_000,
          await agentFolder({ statusDelayMs: undefined }),
          'on',
        );
        const agent = await agentFolder({ statusDelayMs: 60_000 });
        const r = probe(
          java,
          long,
          [`-javaagent:${agent.stub}`],
          [`watch=${path.join(agent.dir, 'status')}`],
        );
        expect(await r.exit).toBe(0);
        await r.closed; // all its output read
        expect(r.stdout()).toBe(`started${os.EOL}done${os.EOL}`);
        expect(r.stderr()).toBe('');
        expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
      }, 150_000);

      it('adds little to a program’s start', async () => {
        const agent = await agentFolder({ statusDelayMs: undefined });
        const time = async (extra: string[]) => {
          const begin = performance.now();
          expect(await probe(java, 0, extra).exit).toBe(0);
          return performance.now() - begin;
        };
        const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
        await time([]); // warm the file cache
        const plain: number[] = [];
        const withAgent: number[] = [];
        for (let i = 0; i < 5; i++) {
          plain.push(await time([]));
          withAgent.push(await time([`-javaagent:${agent.stub}`]));
        }
        const cost = median(withAgent) - median(plain);
        console.log(
          `Java ${major}: start ${median(plain).toFixed(0)} ms, with the agent ${cost.toFixed(0)} ms more`,
        );
        // Generous, for slow CI machines: it's tens of milliseconds on a laptop.
        expect(cost).toBeLessThan(1000);
      }, 60_000);

      it.skipIf(major < 11)(
        'leaves class-data sharing on: no warning in the program’s output',
        // A class-data dump, then a program that ends at its first status (30 s at most): over the
        // default 20 s on a loaded runner.
        { timeout: 90_000 },
        async (ctx) => {
          // A shared archive of our own, like the one most JDKs ship (this test's may not), made for
          // runs with an agent (java.instrument). Appending to the bootstrap class path would make
          // HotSpot warn on every start.
          const archive = path.join(shared.work, `classes-${major}.jsa`);
          const dump = spawnSync(
            java,
            [
              '-Xshare:dump',
              '--add-modules',
              'java.instrument',
              `-XX:SharedArchiveFile=${archive}`,
              '-cp',
              progDir,
            ],
            { encoding: 'utf8' },
          );
          // Some builds can't share classes at all (one macOS JDK), and then can't warn about it.
          if (/not supported in this VM/.test(`${dump.stdout}${dump.stderr}`)) return ctx.skip();
          expect(dump.status, dump.stderr).toBe(0);
          const agent = await agentFolder();
          const r = probe(
            java,
            30_000,
            [`-XX:SharedArchiveFile=${archive}`, '-Xshare:auto', `-javaagent:${agent.stub}`],
            untilStatus(agent),
          );
          expect(await r.exit).toBe(0);
          await r.closed; // all its output read
          expect(r.stderr()).toBe('');
          expect(r.stdout(), 'no status within 30 s').toBe(
            `started${os.EOL}status seen${os.EOL}done${os.EOL}`,
          );
          expect(await statusOf(agent.dir, r.child.pid)).toMatchObject({ enabled: true });
        },
      );

      it('follows a change of port, and turns off for a program started with startup agents off', async () => {
        const agent = await agentFolder();
        const r = probe(java, OUTLIVES_TEST, [`-javaagent:${agent.stub}`]);
        await started(r);
        await expect.poll(() => statusOf(agent.dir, r.child.pid), SEEN).toMatchObject({ appliedConfig: 1 });
        await agent.update({ config: 2, proxyPort: 9001, seq: 2 });
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
          .toMatchObject({ appliedConfig: 2, port: 9001 });
        await agent.update({ config: 3, startup: false, seq: 3 });
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
          .toMatchObject({
            enabled: false,
            reason: 'startup-off',
          });
        expectStillRunning(r);
      });

      it('runs its control thread at normal priority, so a busy program can’t starve it', async () => {
        const agent = await agentFolder();
        const r = probe(java, 300, [`-javaagent:${agent.stub}`], ['threads']);
        expect(await r.exit).toBe(0);
        // Windows honours Java's priorities: at the lowest, a busy program kept the agent from
        // reading its settings for seconds.
        expect(r.stdout()).toContain(`thread wirescry-agent-control priority 5 daemon true${os.EOL}`);
        expect(r.stdout().match(/^thread /gm)).toHaveLength(1);
      });

      it(
        'doesn’t write a status file for a short program, nor before main',
        { timeout: 90_000 },
        async (context) => {
          // Asked to write at once, it still waits for the control thread's first read, a second after
          // its start and so after main: nothing as main starts, then the status (seen, not timed).
          // Shown only when main came within a second of the JVM's start, which the agent's is after;
          // a busy machine can take longer, and then a status at main is no fault.
          const quickAgent = await agentFolder();
          const quick = probe(
            java,
            30_000,
            [`-javaagent:${quickAgent.stub}`],
            [`status-at-main=${path.join(quickAgent.dir, 'status')}`, ...untilStatus(quickAgent)],
          );
          expect(await quick.exit).toBe(0);
          await quick.closed; // all its output read
          const atMain = /^(no )?status at main after (\d+) ms$/m.exec(quick.stdout());
          expect(atMain, quick.stdout()).not.toBeNull();
          if (Number(atMain![2]) < 1000) expect(atMain![1], 'a status before main').toBe('no ');
          expect(quick.stdout().replace(atMain![0], 'at main'), 'no status within 30 s').toBe(
            `started${os.EOL}at main${os.EOL}status seen${os.EOL}done${os.EOL}`,
          );

          const agent = await agentFolder({ statusDelayMs: undefined }); // 5 s, like javac
          const statusDir = path.join(agent.dir, 'status');
          // A short program ends before its first status is due, 5 s from the agent's start, which is
          // after this one's: a whole run timed here under 5 s shows it. 2.5 s runs past the agent's
          // first reads, a second apart, so an agent that wrote at once would have. A busy machine can
          // stretch a run past 5 s, which shows nothing, so it's tried again.
          for (let attempt = 1; ; attempt++) {
            const begin = performance.now();
            const r = probe(java, 2500, [`-javaagent:${agent.stub}`]);
            expect(await r.exit).toBe(0);
            if (performance.now() - begin < 5000) {
              // No earlier run's file either, the first time.
              const left = await readdir(statusDir);
              expect(
                attempt === 1 ? left : left.filter((name) => name.startsWith(`${r.child.pid}-`)),
              ).toEqual([]);
              break;
            }
            if (attempt === 3) return context.skip('three runs of a 2.5 s program each took over 5 s');
          }
        },
      );

      it(
        'never stops a program: a missing agent jar, or names Wirescry would never write',
        // A control of up to 47 s (30 s and a cold start), then four programs of up to 45 s, each
        // after a start of up to 17 s.
        { timeout: 360_000 },
        async () => {
          // Each program runs long enough for a loaded agent's first status file, had it loaded: it
          // would read these settings, which ask for one at once.
          const long = await noStatusLength(java, 5000, await agentFolder(), 'on');
          const agent = await agentFolder();
          const file = path.join(agent.dir, 'control.properties');
          const good = await readFile(file, 'utf8');
          // Written by hand: formatControl refuses all but the first.
          // A folder whose name passes the prefix check, for a name that climbs back out of it.
          await mkdir(path.join(agent.dir, 'jars', 'wirescry-agent-impl-0'), { mode: 0o700 });
          for (const impl of [
            'jars/wirescry-agent-impl-0.0.0-missing.jar',
            'jars/evil.jar',
            `jars/../${agent.impl}`,
            `jars/wirescry-agent-impl-0/../${path.basename(agent.impl)}`,
          ]) {
            await writeWhole(file, good.replace(/impl=.*/, `impl=${impl}`));
            const r = probe(java, long, [`-javaagent:${agent.stub}`]);
            expect(await r.exit).toBe(0);
            expect(r.stdout()).toBe(`started${os.EOL}done${os.EOL}`);
            expect(r.stderr()).toBe('');
            expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
          }
        },
      );

      it('never loads the agent from a control file naming it twice', { timeout: 150_000 }, async () => {
        // An agent that loads and finds its settings bad writes a status after its default 5 s:
        // timed here, with a protocol it doesn't know. A key given twice and an unknown protocol
        // both leave the settings unread (Control.parse gives null), so both keep that default.
        const bad = await agentFolder();
        const badFile = path.join(bad.dir, 'control.properties');
        await writeWhole(badFile, (await readFile(badFile, 'utf8')).replace('protocol=1', 'protocol=2'));
        const long = await noStatusLength(java, 9000, bad, 'bad-control');
        const agent = await agentFolder();
        const file = path.join(agent.dir, 'control.properties');
        const good = await readFile(file, 'utf8');
        // Had the stub taken the second name, the agent would load, find the key twice, and write
        // a status file after its default 5 s.
        const names = `jars/wirescry-agent-impl-0.0.0-missing.jar\nimpl=${agent.impl}`;
        await writeWhole(file, good.replace(/impl=.*/, `impl=${names}`));
        const r = probe(java, long, [`-javaagent:${agent.stub}`]);
        expect(await r.exit).toBe(0);
        expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
      });

      it(
        'ignores keys it doesn’t know, and turns off for a protocol it doesn’t or a key given twice',
        // Three programs, each ending at its first status: 30 s at most, after a start that a cold
        // Windows runner has taken 17 s over.
        { timeout: 180_000 },
        async () => {
          const agent = await agentFolder();
          const file = path.join(agent.dir, 'control.properties');
          const good = await readFile(file, 'utf8');
          // From a newer Wirescry that only added a key.
          await writeWhole(file, good.replace('end=1', 'newerSetting=yes\nend=1'));
          const r = probe(java, 30_000, [`-javaagent:${agent.stub}`], untilStatus(agent));
          expect(await r.exit).toBe(0);
          await r.closed; // all its output read
          expect(r.stdout(), 'no status within 30 s').toContain(`status seen${os.EOL}`);
          expect(await statusOf(agent.dir, r.child.pid)).toMatchObject({ enabled: true, reason: 'on' });
          await writeWhole(file, good.replace('end=1', 'enabled=false\nend=1'));
          // These two wait for the default 5 s, and end once they've written.
          const twice = probe(java, 30_000, [`-javaagent:${agent.stub}`], untilStatus(agent));
          expect(await twice.exit).toBe(0);
          await twice.closed;
          expect(twice.stdout(), 'no status within 30 s').toContain(`status seen${os.EOL}`);
          expect(await statusOf(agent.dir, twice.child.pid)).toMatchObject({
            enabled: false,
            reason: 'bad-control',
          });
          await writeWhole(file, good.replace('protocol=1', 'protocol=2'));
          // Without good settings, the status file waits the default 5 s.
          const r2 = probe(java, 30_000, [`-javaagent:${agent.stub}`], untilStatus(agent));
          expect(await r2.exit).toBe(0);
          await r2.closed;
          expect(r2.stdout(), 'no status within 30 s').toContain(`status seen${os.EOL}`);
          expect(await statusOf(agent.dir, r2.child.pid)).toMatchObject({
            enabled: false,
            reason: 'bad-control',
          });
        },
      );

      it.skipIf(!posix)(
        'refuses files other users can change, and the program still runs',
        async () => {
          // Each runs long enough for a loaded agent's first status file, had it loaded. With the
          // folder unsafe, an agent turns off before reading its settings, and so writes after its
          // default 5 s: timed with that default.
          const long = await noStatusLength(
            java,
            2000,
            await agentFolder({ statusDelayMs: undefined }),
            'on',
          );
          const agent = await agentFolder();
          await chmod(agent.dir, 0o770);
          const r = probe(java, long, [`-javaagent:${agent.stub}`]);
          expect(await r.exit).toBe(0);
          expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
          await chmod(agent.dir, 0o700);
          await chmod(path.join(agent.dir, agent.impl), 0o666);
          const r2 = probe(java, long, [`-javaagent:${agent.stub}`]);
          expect(await r2.exit).toBe(0);
          expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
          // A link in place of the jar, even to a private copy: a link could be pointed elsewhere.
          const copy = path.join(path.dirname(agent.dir), 'copy.jar');
          await rename(path.join(agent.dir, agent.impl), copy);
          await chmod(copy, 0o600);
          await symlink(copy, path.join(agent.dir, agent.impl));
          const r3 = probe(java, long, [`-javaagent:${agent.stub}`]);
          expect(await r3.exit).toBe(0);
          expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
        },
        // A control of up to 47 s, then three programs of up to 45 s, each after a start of up to 17 s.
        300_000,
      );

      it.skipIf(!posix)('turns off when the control file becomes writable by others', async () => {
        const agent = await agentFolder();
        const r = probe(java, OUTLIVES_TEST, [`-javaagent:${agent.stub}`]);
        await expect.poll(() => statusOf(agent.dir, r.child.pid), SEEN).toMatchObject({ enabled: true });
        // Writable by others only (not the group), so each check is tested on its own.
        await chmod(path.join(agent.dir, 'control.properties'), 0o602);
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
          .toMatchObject({
            enabled: false,
            reason: 'unsafe-files',
          });
        expectStillRunning(r);
      });

      it('rides out one bad read, and turns off after three or a missing file', async (context) => {
        const agent = await agentFolder();
        const file = path.join(agent.dir, 'control.properties');
        const r = probe(java, OUTLIVES_TEST, [`-javaagent:${agent.stub}`]);
        // Half-written: no end=1.
        const writeBad = async () => writeWhole(file, (await readFile(file, 'utf8')).replace('end=1\n', ''));
        // A good file with new settings, which the status names once the agent has read it (and so
        // counts no bad reads before it). It moves the heartbeat too, as Wirescry's writes do: on
        // Java 8 that alone says Wirescry runs, and a slow run would otherwise find the agent off.
        const writeGood = async () => {
          await agent.update({ seq: agent.control().seq + 1 });
          return agent.control().config;
        };
        const readGood = (config: number) =>
          expect
            .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
            .toMatchObject({ enabled: true, reason: 'on', appliedConfig: config });
        // Reads are a second apart, so a bad file left 1.2 s is read at most twice; three in a row
        // turn the agent off. A busy machine can leave it 2 s or more, which shows nothing, so it's
        // tried again once the agent has read a good file. (It can also put off a read past the
        // 1.2 s, so that none sees the bad file: then this shows little, but fails nothing.)
        let config = agent.control().config;
        for (let attempt = 1; ; attempt++) {
          await readGood(config);
          const begin = performance.now();
          await writeBad();
          await new Promise((resolve) => setTimeout(resolve, 1200));
          const during = await statusOf(agent.dir, r.child.pid);
          config = await writeGood();
          if (performance.now() - begin < 2000) {
            // A read has seen it, unless the machine was slow, and the agent is still on.
            expect(during).toMatchObject({ enabled: true, reason: 'on' });
            break;
          }
          if (attempt === 3) return context.skip('three bad files each stayed 2 s or more');
        }
        // The good file is read, and the agent on, before three bad reads in a row turn it off.
        await readGood(config);
        await writeBad();
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
          .toMatchObject({
            enabled: false,
            reason: 'bad-control',
          });
        await readGood(await writeGood());
        await rm(file);
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
          .toMatchObject({
            enabled: false,
            reason: 'no-control',
          });
        expectStillRunning(r);
      }, 90_000);

      it.skipIf(major < 9)('turns off within seconds when Wirescry’s process is gone (Java 9+)', async () => {
        // Stands in for Wirescry's backend.
        const wirescry = track(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']));
        const agent = await agentFolder({ wirescryPid: wirescry.pid });
        const r = probe(java, OUTLIVES_TEST, [`-javaagent:${agent.stub}`]);
        await expect.poll(() => statusOf(agent.dir, r.child.pid), SEEN).toMatchObject({ enabled: true });
        wirescry.kill('SIGKILL');
        // Seen at the next read, a second on; a busy machine can take longer to write and show it.
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
          .toMatchObject({
            enabled: false,
            reason: 'wirescry-gone',
          });
        expectStillRunning(r);
      });

      it('turns off when Wirescry’s heartbeat stops for 15 reads, and on when it starts again', async () => {
        // No pid: the heartbeat alone, as on Java 8.
        const begin = performance.now();
        const agent = await agentFolder({ wirescryPid: undefined });
        const r = probe(java, OUTLIVES_TEST, [`-javaagent:${agent.stub}`]);
        await expect.poll(() => statusOf(agent.dir, r.child.pid), SEEN).toMatchObject({ enabled: true });
        // Its first read, before main, comes after the folder is written, and reads are a second
        // apart: 15 with no heartbeat take at least 14 s more. So a status read 8 s in shows it still
        // on; a read a busy machine put off past 14 s can't say, and isn't checked.
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, begin + 8000 - performance.now())));
        const meanwhile = await statusOf(agent.dir, r.child.pid);
        if (performance.now() - begin < 14_000) expect(meanwhile).toMatchObject({ enabled: true });
        await expect
          .poll(() => statusOf(agent.dir, r.child.pid), { timeout: 30_000 })
          .toMatchObject({
            enabled: false,
            reason: 'wirescry-gone',
          });
        await agent.update({ seq: 2 });
        await expect.poll(() => statusOf(agent.dir, r.child.pid), SEEN).toMatchObject({ enabled: true });
        expectStillRunning(r);
      }, 90_000);

      describe('attached', () => {
        it('lists the program by its main class only, never its arguments', async () => {
          const r = probe(java, OUTLIVES_TEST, [], ['--password=hunter2']);
          await started(r);
          const { code, lines, why } = attacher(['list']);
          expect(code, why).toBe(0);
          expect(lines).toContainEqual({ pid: String(r.child.pid), name: 'Probe' });
          expect(JSON.stringify(lines)).not.toContain('hunter2');
          // The attacher leaves itself out.
          expect(lines.every((l: { name: string }) => !l.name.includes('wirescry-attach'))).toBe(true);
          expectStillRunning(r);
        });

        it('attaches, reports, follows Detach, and a second attach changes nothing', async () => {
          const agent = await agentFolder({ startup: false });
          const r = probe(java, OUTLIVES_TEST);
          await started(r);
          const id = newId();
          const { code, lines, why } = attacher(['load', String(r.child.pid), agent.stub, `id=${id}`]);
          expect(code, why).toBe(0);
          expect(lines[0]).toMatchObject({ ok: true });
          expect(lines[0].java).toMatch(major === 8 ? /^1\.8/ : new RegExp(`^${major}`));
          // startup=false doesn't apply to an attached agent.
          await expect
            .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
            .toMatchObject({
              route: 'attach',
              id,
              enabled: true,
            });
          await agent.update({ detached: [id], config: 2, seq: 2 });
          await expect
            .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
            .toMatchObject({ enabled: false, reason: 'detached' });
          expectAttached(['load', String(r.child.pid), agent.stub, `id=${newId()}`]);
          await agent.update({ detached: [], config: 3, seq: 3 });
          await expect
            .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
            .toMatchObject({ enabled: true, appliedConfig: 3 });
          // Still the first agent, and only one status file.
          expect((await readStatuses(agent.dir)).map((s) => s.id)).toEqual([id]);
          expectStillRunning(r);
          expect(r.stdout()).toBe(`started${os.EOL}`);
        });

        it.skipIf(major < 9)('names a program that refuses agents loaded while it runs', async () => {
          const agent = await agentFolder();
          const r = probe(java, OUTLIVES_TEST, ['-XX:-EnableDynamicAgentLoading']);
          await started(r);
          const { code, lines, why } = attacher(['load', String(r.child.pid), agent.stub, `id=${newId()}`]);
          expect(code, why).toBe(1);
          expect(lines[0]).toMatchObject({ ok: false, reason: 'dynamic-loading-disabled' });
          expectStillRunning(r);
        });

        it('refuses bad arguments, and a pid with no JVM', async () => {
          const agent = await agentFolder();
          expect(attacher(['load', '12x', agent.stub, 'id=a']).lines[0]).toMatchObject({ reason: 'bad-pid' });
          expect(attacher(['load', '1', 'relative.jar', 'id=a']).lines[0]).toMatchObject({
            reason: 'bad-jar',
          });
          expect(attacher(['nonsense']).lines[0]).toMatchObject({ reason: 'usage' });
          // A process that exists but isn't a JVM: this test's own Node.
          const notJava = attacher(['load', String(process.pid), agent.stub, 'id=a']);
          expect(notJava.code).toBe(1);
          expect(notJava.lines[0]).toMatchObject({ ok: false });
          // Refused before attaching: an attach would send it SIGQUIT, which ends a process that
          // isn't Java (this test's own, here).
          expect(notJava.lines[0].reason).toBe('not-a-jvm');
        });

        it('starts nothing for attach arguments without a good id', async () => {
          const agent = await agentFolder();
          // Outlives the test by far (afterEach ends it). It used to run for 8 s; on a busy machine
          // the test's six attaches took longer, and an attach that reaches a program as it exits
          // fails with "Premature EOF".
          const r = probe(java, OUTLIVES_TEST);
          await started(r);
          // A dot would make a writable file name; the others can't name a file at all.
          for (const args of ['id=bad.id', 'id=../x', 'id=', 'nonsense', 'id=a,id=b']) {
            expectAttached(['load', String(r.child.pid), agent.stub, args]);
          }
          await new Promise((resolve) => setTimeout(resolve, 1500));
          expect(await readStatuses(agent.dir)).toEqual([]);
          // Nothing written anywhere: the id would have named the status file.
          expect(await readdir(path.join(agent.dir, 'status'))).toEqual([]);
          expect((await readdir(agent.dir)).sort()).toEqual([
            'control.properties',
            'jars',
            'status',
            'wirescry-agent.jar',
          ]);
          expect((await readdir(path.dirname(agent.dir))).sort()).toEqual(['java-agent']);
          // None of them started an agent, so a good id still can.
          const id = newId();
          expectAttached(['load', String(r.child.pid), agent.stub, `id=${id}`]);
          await expect
            .poll(() => statusOf(agent.dir, r.child.pid), SEEN)
            .toMatchObject({ id, enabled: true });
          // Every attach above reached a program that was still running.
          expectStillRunning(r);
          expect(r.stdout()).toBe(`started${os.EOL}`);
        }, 60_000);
      });
    });
  }
});
