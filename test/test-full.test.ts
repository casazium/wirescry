/**
 * scripts/test-full.mjs: runs the suite, shows its output and keeps all of it in a log that ends
 * with a summary of what failed, read from the output.
 */
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { closeSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  footer,
  shower,
  gitInfo,
  lineSplitter,
  openNew,
  runName,
  runSuite,
  stripAnsi,
  summarize,
  summarizeStreams,
} from '../scripts/test-full.mjs';

const script = path.join(import.meta.dirname, '..', 'scripts', 'test-full.mjs');
const repo = path.join(import.meta.dirname, '..');

let work: string;

beforeEach(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), 'test-full-'));
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/**
 * Variables by which Vitest (through std-env) knows it runs under an AI agent, and then uses its
 * plain `minimal` reporter instead of the `default` one a terminal and CI get.
 */
const AGENT_VARS = [
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'REPL_ID',
  'GEMINI_CLI',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'OPENCODE',
  'AUGMENT_AGENT',
  'GOOSE_PROVIDER',
  'JUNIE_DATA',
  'JUNIE_SHIM_PATH',
  'COPILOT_AGENT',
  'COPILOT_CLI',
  'CURSOR_AGENT',
];

/**
 * This process's environment without the outer Vitest run's variables, and without an agent's,
 * so the inner Vitest uses the reporter it uses in a terminal and on CI.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('VITEST') && k !== 'TEST') env[k] = v;
  delete env.NODE_ENV;
  for (const k of AGENT_VARS) delete env[k];
  return env;
}

/** A writable that keeps what's written. */
function collector() {
  const chunks: string[] = [];
  return { write: (c: Buffer | string) => (chunks.push(String(c)), true), text: () => chunks.join('') };
}

/** A throwaway project whose tests use Vitest's globals, so they need no node_modules. */
async function project(files: Record<string, string>) {
  const dir = path.join(work, 'project');
  await mkdir(path.join(dir, 't'), { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, 't', name), body);
  return dir;
}

const PASSING = `it('adds', () => { if (1 + 1 !== 2) throw new Error('math'); });\n`;
const FAILING = `describe('group', () => { it('fails here', () => { throw new Error('boom one\\nsecond line'); }); });\n`;
const HOOK = `describe('hooked', () => { beforeAll(() => { throw new Error('hook broke'); }); it('never runs', () => {}); });\n`;
const LATE = `it('late throw', () => { setTimeout(() => { throw new Error('late boom'); }, 0); });\nit('waits', async () => { await new Promise((r) => setTimeout(r, 50)); });\n`;
const SYNTAX = `it('x', () => { (\n`;

function logsIn(dir: string) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.log'))
    .sort();
}

/** The text of the one log in `dir`, and its path. */
function onlyLog(dir: string) {
  const names = logsIn(dir);
  expect(names).toHaveLength(1);
  const file = path.join(dir, names[0] ?? '');
  return { file, name: names[0] ?? '', text: readFileSync(file, 'utf8') };
}

describe('stripAnsi', () => {
  it('removes colors, cursor moves and links', () => {
    expect(stripAnsi('\u001b[31m×\u001b[39m fails \u001b[2K\u001b[1A')).toBe('× fails ');
    expect(stripAnsi('\u001b]8;;https://x\u0007link\u001b]8;;\u0007')).toBe('link');
  });

  it('leaves plain text and lone brackets alone', () => {
    expect(stripAnsi(' FAIL  t/a.test.ts > [x] ❯ ⎯')).toBe(' FAIL  t/a.test.ts > [x] ❯ ⎯');
  });
});

describe('runName', () => {
  const date = new Date('2026-12-05T13:20:52.123Z');

  it('has the UTC time without colons, the branch and the commit', () => {
    expect(runName(date, { branch: 'main', sha: 'abc123', dirty: false })).toBe(
      'suite-2026-12-05T13-20-52Z-main-abc123',
    );
  });

  it('makes the branch safe for a file name and marks uncommitted changes', () => {
    const name = runName(date, { branch: 'feat/a b:c\\d', sha: 'abc', dirty: true });
    expect(name).toBe('suite-2026-12-05T13-20-52Z-feat-a-b-c-d-abc-dirty');
    expect(name).not.toMatch(/[/\\: ]/);
  });

  it('works without git', () => {
    expect(runName(date, { branch: 'nogit', sha: undefined, dirty: false })).toBe(
      'suite-2026-12-05T13-20-52Z-nogit',
    );
  });
});

describe('gitInfo', () => {
  it('reads this checkout', () => {
    const info = gitInfo(repo);
    const sha = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).stdout.trim();
    expect(info.sha).toBe(sha);
    expect(info.branch).not.toBe('nogit');
  });

  it('says nogit outside a repository and in a missing folder', () => {
    expect(gitInfo(work)).toEqual({ branch: 'nogit', sha: undefined, dirty: false });
    expect(gitInfo(path.join(work, 'missing'))).toEqual({ branch: 'nogit', sha: undefined, dirty: false });
  });

  it('says detached on a detached HEAD, and dirty with uncommitted changes', () => {
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: work,
        encoding: 'utf8',
      });
    git('init', '-q');
    writeFileSync(path.join(work, 'a'), '1');
    git('add', 'a');
    git('commit', '-qm', 'one');
    expect(gitInfo(work).dirty).toBe(false);
    git('checkout', '-q', '--detach');
    expect(gitInfo(work).branch).toBe('detached');
    writeFileSync(path.join(work, 'a'), '2');
    expect(gitInfo(work).dirty).toBe(true);
  });
});

describe('openNew', () => {
  it('never replaces a log: a second one with the same name gets -2, then -3', () => {
    const a = openNew(work, 'suite-x');
    const b = openNew(work, 'suite-x');
    const c = openNew(work, 'suite-x');
    for (const f of [a, b, c]) closeSync(f.fd);
    expect([a, b, c].map((f) => path.basename(f.file))).toEqual([
      'suite-x.log',
      'suite-x-2.log',
      'suite-x-3.log',
    ]);
  });

  it('throws for errors other than an existing file', () => {
    expect(() => openNew(path.join(work, 'missing'), 'suite-x')).toThrow(/ENOENT/);
  });
});

describe('lineSplitter', () => {
  it('passes on whole lines only, joining characters and escapes split across chunks', () => {
    const lines: string[] = [];
    const split = lineSplitter((l) => lines.push(l));
    const bytes = Buffer.from('a \u001b[31m×\u001b[39m b\r\nc ❯ d\n');
    // Split inside the escape sequence and inside the three bytes of ×.
    const cuts = [4, bytes.indexOf(Buffer.from('×')) + 1, bytes.indexOf(Buffer.from('❯')) + 2];
    let at = 0;
    for (const cut of [...cuts, bytes.length]) {
      split.write(bytes.subarray(at, cut));
      at = cut;
    }
    expect(lines).toEqual(['a \u001b[31m×\u001b[39m b', 'c ❯ d']);
    expect(lines.map(stripAnsi)).toEqual(['a × b', 'c ❯ d']);
  });

  it('gives the last line at the end even without a newline, and nothing more after', () => {
    const lines: string[] = [];
    const split = lineSplitter((l) => lines.push(l));
    split.write('one\ntwo');
    expect(lines).toEqual(['one']);
    split.end();
    split.end();
    expect(lines).toEqual(['one', 'two']);
  });
});

// Lines as Vitest 5 prints them when its output is piped.
const REPORT = `
 RUN  v5.0.5 /p

 ❯ t/syntax.test.js (0 test)
 ❯ t/ok.test.js (2 tests | 1 failed) 2ms
   ❯ group (1)
     × fails here 1ms
 ❯ t/hook.test.js (1 test | 1 skipped) 2ms

 Test Files  3 failed | 1 passed (4)
      Tests  1 failed | 3 passed | 1 skipped (5)
     Errors  1 error
   Start at  08:30:08
   Duration  152ms

⎯⎯⎯⎯⎯⎯ Failed Suites 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  t/hook.test.js > hooked
Error: hook broke
 ❯ t/hook.test.js:1:52

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯

 FAIL  t/syntax.test.js [ t/syntax.test.js ]
Error: Failed to parse source for import analysis

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  t/ok.test.js > group > fails here
Error: boom one
second line

⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

Vitest caught 1 unhandled error during the test run.

⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯
Error: late boom
 ❯ Timeout._onTimeout t/late.test.js:1:51
This error originated in "t/late.test.js" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.
⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯
`.split('\n');

describe('summarize', () => {
  it('reads the totals, every FAIL with its first error line, and unhandled errors', () => {
    const s = summarize(REPORT);
    expect(s.totals).toEqual([
      'Test Files  3 failed | 1 passed (4)',
      'Tests  1 failed | 3 passed | 1 skipped (5)',
      'Errors  1 error',
    ]);
    expect(s.failures).toEqual([
      { name: 't/hook.test.js > hooked', message: 'Error: hook broke' },
      {
        name: 't/syntax.test.js [ t/syntax.test.js ]',
        message: 'Error: Failed to parse source for import analysis',
      },
      { name: 't/ok.test.js > group > fails here', message: 'Error: boom one' },
    ]);
    expect(s.unhandledCount).toBe(1);
    expect(s.unhandled).toEqual([
      { kind: 'Uncaught Exception', message: 'Error: late boom', file: 't/late.test.js' },
    ]);
    // The × lines are only a fallback when Vitest's report is missing.
    expect(s.marked).toEqual([]);
  });

  it('lists a FAIL once, and gives no message when the next text is a rule', () => {
    const s = summarize([
      '⎯⎯⎯ Failed Tests 2 ⎯⎯⎯',
      ' FAIL  t/a.test.ts > x',
      '',
      '⎯⎯⎯[1/2]⎯',
      ' FAIL  t/a.test.ts > x',
      'Error: again',
    ]);
    expect(s.failures).toEqual([{ name: 't/a.test.ts > x', message: '' }]);
  });

  it('falls back to the × marks, with their files, when the run ended before the report', () => {
    const s = summarize([
      ' ❯ t/a.test.ts (3 tests | 1 failed) 5ms',
      '   × breaks 3ms',
      ' ✓ t/b.test.ts (1 test) 1ms',
      ' ❯ t/c.test.mjs (1 test)',
      '   × also',
    ]);
    expect(s.totals).toEqual([]);
    expect(s.failures).toEqual([]);
    expect(s.marked).toEqual(['t/a.test.ts > breaks', 't/c.test.mjs > also']);
  });

  it('finds nothing in a passing run or in unrelated output', () => {
    const s = summarize([
      ' ✓ t/a.test.ts (2 tests) 3ms',
      '',
      ' Test Files  1 passed (1)',
      '      Tests  2 passed (2)',
      'FAILED to reach host',
      'Tests: fine',
    ]);
    expect(s).toEqual({
      totals: ['Test Files  1 passed (1)', 'Tests  2 passed (2)'],
      failures: [],
      unhandledCount: 0,
      unhandled: [],
      marked: [],
    });
  });
});

describe('summarize, harder output', () => {
  it('gives each test of a group that failed with one error that error, not the next FAIL line', () => {
    const s = summarize([
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯',
      ' FAIL  |node| t/a.test.js > g > one',
      ' FAIL  |node| t/a.test.js > g > two',
      'Error: shared',
      '⎯⎯⎯[1/2]⎯',
      ' FAIL  |node| t/b.test.js > three',
      'Error: own',
    ]);
    expect(s.failures).toEqual([
      { name: '|node| t/a.test.js > g > one', message: 'Error: shared' },
      { name: '|node| t/a.test.js > g > two', message: 'Error: shared' },
      { name: '|node| t/b.test.js > three', message: 'Error: own' },
    ]);
  });

  it('keeps the file of × marks when Vitest names a project', () => {
    const s = summarize([
      ' ❯ |node| t/a.test.js (2 tests | 2 failed) 3ms',
      '   ❯ g (2)',
      '     × one 1ms',
      ' ❯ |ui| t/b.test.tsx (1 test | 1 failed)',
      '   × two',
    ]);
    expect(s.marked).toEqual(['t/a.test.js > one', 't/b.test.tsx > two']);
  });

  it("ignores a test's own output that looks like Vitest's report", () => {
    const s = summarize([
      ' FAIL  not a vitest line',
      ' Tests  9 fake (9)',
      ' ❯ t/a.test.ts (1 test | 1 failed) 3ms',
      '   × real 2ms',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed (1)',
    ]);
    expect(s.failures).toEqual([]);
    expect(s.totals).toEqual(['Test Files  1 failed (1)', 'Tests  1 failed (1)']);
    expect(s.marked).toEqual(['t/a.test.ts > real']);
  });

  it('ignores a FAIL line inside an error message: only one after a rule or another FAIL counts', () => {
    const s = summarize([
      '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯',
      '',
      ' FAIL  t/a.test.ts > real',
      'Error: first',
      ' FAIL  inner/z.test.ts > q',
      'rest',
    ]);
    expect(s.failures).toEqual([{ name: 't/a.test.ts > real', message: 'Error: first' }]);
  });

  it("ignores a rule and FAIL line a test printed before Vitest's report", () => {
    const s = summarize([
      '⎯⎯⎯⎯⎯⎯⎯⎯',
      ' FAIL  fake/file.test.ts > nope',
      '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯',
      ' FAIL  t/a.test.ts > real',
      'Error: real',
    ]);
    expect(s.failures).toEqual([{ name: 't/a.test.ts > real', message: 'Error: real' }]);
  });

  it('names an Unhandled Source Error', () => {
    const s = summarize(['⎯⎯⎯ Unhandled Source Error ⎯⎯⎯', 'TypeError: x']);
    expect(s.unhandled).toEqual([
      { kind: 'Unhandled Source Error', message: 'TypeError: x', file: undefined },
    ]);
  });
});

describe('summarizeStreams', () => {
  // As Vitest's minimal reporter prints them: its file list on stdout, at the same time as its
  // report on stderr.
  const OUT = [
    '',
    ' RUN  v5.0.5 /p',
    '',
    ' ❯ t/hook.test.js (1 test | 1 skipped) 2ms',
    ' ❯ t/ok.test.js (2 tests | 1 failed) 2ms',
    '   ❯ group (1)',
    '     × fails here 1ms',
    '',
    ' Test Files  2 failed (2)',
    '      Tests  1 failed | 1 passed | 1 skipped (3)',
  ];
  const ERR = [
    '',
    '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  t/hook.test.js > hooked',
    'Error: hook broke',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  t/ok.test.js > group > fails here',
    'Error: boom one',
    '⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯',
  ];
  const NAMED = [
    { name: 't/hook.test.js > hooked', message: 'Error: hook broke' },
    { name: 't/ok.test.js > group > fails here', message: 'Error: boom one' },
  ];

  it('names every failure even when stdout lines arrived in the middle of the report', () => {
    // The order the lines reached the log in, as on a Windows runner: stdout's file list landed
    // between the banner and the first FAIL line.
    const merged = [...ERR.slice(0, 3), ...OUT, ...ERR.slice(3)];
    expect(summarize(merged).failures).toEqual([NAMED[1]]);
    const s = summarizeStreams(OUT, ERR);
    expect(s.failures).toEqual(NAMED);
    expect(s.totals).toEqual(['Test Files  2 failed (2)', 'Tests  1 failed | 1 passed | 1 skipped (3)']);
    expect(s.marked).toEqual([]);
    expect(s.unhandledCount).toBe(0);
  });

  it("takes the totals from stdout only: a look-alike on stderr is a test's own output", () => {
    const fake = ['stderr | t/a.test.js > a', 'Tests  9 passed (9)'];
    expect(summarizeStreams(OUT, [...ERR, ...fake]).totals).toEqual([
      'Test Files  2 failed (2)',
      'Tests  1 failed | 1 passed | 1 skipped (3)',
    ]);
    expect(summarizeStreams([], [...ERR, ' Test Files  1 failed (1)']).totals).toEqual([]);
  });

  it('lists a failure named on both streams once, and adds one named only on stdout', () => {
    const onOut = ['⎯⎯ Failed Tests 2 ⎯⎯', ' FAIL  t/ok.test.js > group > fails here', 'Error: boom one'];
    expect(summarizeStreams([...OUT, ...onOut], ERR).failures).toEqual(NAMED);
    const other = ['⎯⎯ Failed Tests 1 ⎯⎯', ' FAIL  t/z.test.js > z', 'Error: zed'];
    expect(summarizeStreams(other, ERR).failures).toEqual([
      ...NAMED,
      { name: 't/z.test.js > z', message: 'Error: zed' },
    ]);
  });

  it('falls back to the × marks only when no failure was named, and adds up unhandled errors', () => {
    const cut = summarizeStreams(OUT.slice(0, 7), []);
    expect(cut.failures).toEqual([]);
    expect(cut.marked).toEqual(['t/ok.test.js > fails here']);
    // × marks come only on stdout: one on stderr is a test's own output.
    expect(summarizeStreams([], [' ❯ t/a.test.js (1 test)', '   × ghost']).marked).toEqual([]);
    const unhandled = [
      'Vitest caught 2 unhandled errors during the test run.',
      '⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯',
      'Error: late boom',
      'This error originated in "t/late.test.js" test file.',
    ];
    const s = summarizeStreams(['⎯⎯ Unhandled Rejection ⎯⎯', 'Error: out'], unhandled);
    expect(s.unhandled).toEqual([
      { kind: 'Uncaught Exception', message: 'Error: late boom', file: 't/late.test.js' },
      { kind: 'Unhandled Rejection', message: 'Error: out', file: undefined },
    ]);
    expect(s.unhandledCount).toBe(3);
    expect(
      summarizeStreams(['⎯⎯ Unhandled Rejection ⎯⎯', 'x'], ['⎯⎯ Uncaught Exception ⎯⎯', 'y']).unhandledCount,
    ).toBe(2);
  });
});

describe('shower', () => {
  it('stops writing after the stream fails, by an error event or by throwing', () => {
    const handlers: (() => void)[] = [];
    const written: string[] = [];
    const show = shower({
      write: (c: Buffer | string) => (written.push(String(c)), true),
      on: ((_e: string, h: () => void) => (handlers.push(h), undefined)) as never,
    });
    show('a');
    for (const h of handlers) h();
    show('b');
    expect(written).toEqual(['a']);
    let calls = 0;
    const throwing = shower({
      write: () => {
        calls++;
        throw new Error('EPIPE');
      },
    });
    throwing('a');
    throwing('b');
    expect(calls).toBe(1);
  });

  it('keeps writing to a healthy stream', () => {
    const c = collector();
    const show = shower(c);
    show('a');
    show('b');
    expect(c.text()).toBe('ab');
  });
});

describe('footer', () => {
  const empty = { totals: [], failures: [], unhandledCount: 0, unhandled: [], marked: [] };

  it('names the failures, the unhandled errors and the log', () => {
    const text = footer({
      code: 1,
      signal: null,
      interrupted: false,
      seconds: 2.04,
      summary: summarize(REPORT),
      logFile: '/l/x.log',
    });
    expect(text).toContain('Vitest: exit code 1, 2.0 s');
    expect(text).toContain('Tests  1 failed | 3 passed | 1 skipped (5)');
    expect(text).toContain('Failed (3):\n  t/hook.test.js > hooked\n      Error: hook broke');
    expect(text).toContain('Unhandled errors (1):\n  Uncaught Exception in t/late.test.js: Error: late boom');
    expect(text).toContain('Full log: /l/x.log');
    expect(text).not.toContain('No failure was named');
  });

  it('says so when a run failed without naming a failure, or ended before its report', () => {
    const text = footer({
      code: 1,
      signal: null,
      interrupted: false,
      seconds: 1,
      summary: empty,
      logFile: 'x',
    });
    expect(text).toContain('Vitest printed no totals');
    expect(text).toContain('No failure was named in the output');
    const stopped = footer({
      code: 1,
      signal: 'SIGTERM',
      interrupted: true,
      seconds: 1,
      summary: empty,
      logFile: 'x',
    });
    expect(stopped).toContain('Vitest: stopped by SIGTERM (interrupted)');
  });

  it('counts unhandled errors alone as named failures', () => {
    const text = footer({
      code: 1,
      signal: null,
      interrupted: false,
      seconds: 1,
      summary: {
        ...empty,
        totals: ['Errors  1 error'],
        unhandledCount: 1,
        unhandled: [{ kind: 'Uncaught Exception', message: 'Error: x', file: 't/a.test.ts' }],
      },
      logFile: 'x',
    });
    expect(text).toContain('Unhandled errors (1):');
    expect(text).not.toContain('No failure was named');
  });

  it('says nothing failed for a passing run', () => {
    const text = footer({
      code: 0,
      signal: null,
      interrupted: false,
      seconds: 1,
      summary: { ...empty, totals: ['Tests  2 passed (2)'] },
      logFile: 'x',
    });
    expect(text).not.toMatch(/Failed|Unhandled|No failure|no totals|interrupted/);
  });
});

describe('runSuite, end to end', () => {
  it('a passing run: exit 0, the output shown and logged under a header, and a clean summary', async () => {
    const cwd = await project({ 'ok.test.js': PASSING });
    const logDir = path.join(work, 'logs', 'deeper');
    const out = collector();
    const err = collector();
    const code = await runSuite(['--globals'], { cwd, env: cleanEnv(), logDir, out, err });
    expect(code).toBe(0);
    const { file, name, text: log } = onlyLog(logDir);
    expect(name).toMatch(/^suite-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ-nogit\.log$/);
    expect(log).toMatch(
      /^test:full started .+\nfolder: .+\ngit: nogit -\nnode: v.+\ncommand: .+"run" "--globals"\n/,
    );
    // Piped, Vitest lists only failing files, then its totals.
    expect(log).toContain(' RUN  v');
    expect(log).toContain('Test Files  1 passed (1)');
    expect(log).toContain('Tests  1 passed (1)');
    expect(log).not.toMatch(/Failed|No failure/);
    expect(log).toContain(`Full log: ${file}`);
    // The terminal saw Vitest's output and the same summary.
    expect(out.text()).toContain('Test Files  1 passed (1)');
    expect(out.text()).toContain(`Full log: ${file}`);
  });

  it('a failing run: exit 1, and the summary names each failure, the broken files and the unhandled error', async () => {
    const cwd = await project({
      'ok.test.js': PASSING + FAILING,
      'hook.test.js': HOOK,
      'late.test.js': LATE,
      'syntax.test.js': SYNTAX,
    });
    const out = collector();
    const err = collector();
    // Colors on, as in a terminal: the log and its summary must read the same without them.
    const env: NodeJS.ProcessEnv = { ...cleanEnv(), FORCE_COLOR: '1' };
    delete env.NO_COLOR;
    const code = await runSuite(['--globals'], { cwd, env, logDir: work, out, err });
    expect(code).toBe(1);
    const log = onlyLog(work).text;
    const summary = log.slice(log.indexOf('test:full summary'));
    expect(summary).toContain('Vitest: exit code 1');
    expect(summary).toContain('Failed (3):');
    expect(summary).toContain('t/ok.test.js > group > fails here\n      Error: boom one');
    expect(summary).toContain('t/hook.test.js > hooked\n      Error: hook broke');
    expect(summary).toMatch(/t\/syntax\.test\.js .*\n {6}Error: /);
    expect(summary).toContain('Uncaught Exception in t/late.test.js: Error: late boom');
    // Vitest's error details went to stderr: shown there, and kept in the log with stdout.
    expect(err.text()).toContain('hook broke');
    expect(log.indexOf('hook broke')).toBeLessThan(log.indexOf('test:full summary'));
    expect(err.text()).toContain('\u001b[');
    expect(log).not.toContain('\u001b[');
  });

  it('passes arguments on to Vitest, and never replaces an earlier log', async () => {
    const cwd = await project({ 'ok.test.js': PASSING, 'other.test.js': FAILING });
    const now = () => new Date('2026-12-05T00:00:00Z');
    const options = { cwd, env: cleanEnv(), logDir: work, out: collector(), err: collector(), now };
    expect(await runSuite(['--globals', 't/ok.test.js'], options)).toBe(0);
    expect(await runSuite(['--globals', 't/other.test.js'], options)).toBe(1);
    expect(logsIn(work)).toEqual([
      'suite-2026-12-05T00-00-00Z-nogit-2.log',
      'suite-2026-12-05T00-00-00Z-nogit.log',
    ]);
    const first = readFileSync(path.join(work, 'suite-2026-12-05T00-00-00Z-nogit.log'), 'utf8');
    expect(first).toContain('t/ok.test.js');
    expect(first).not.toContain('other.test.js > ');
    expect(readFileSync(path.join(work, 'suite-2026-12-05T00-00-00Z-nogit-2.log'), 'utf8')).toContain(
      't/other.test.js > group > fails here',
    );
  });

  it('a filter that matches no file: exit 1, and the summary says no failure was named', async () => {
    const cwd = await project({ 'ok.test.js': PASSING });
    const code = await runSuite(['--globals', 't/none.test.js'], {
      cwd,
      env: cleanEnv(),
      logDir: work,
      out: collector(),
      err: collector(),
    });
    expect(code).toBe(1);
    const log = onlyLog(work).text;
    expect(log).toContain('No test files found');
    expect(log).toContain('No failure was named in the output');
  });

  it("logs why when Vitest can't start, and returns 1", async () => {
    const out = collector();
    const code = await runSuite([], {
      cwd: path.join(work, 'missing'),
      env: cleanEnv(),
      logDir: work,
      out,
      err: collector(),
    });
    expect(code).toBe(1);
    const log = onlyLog(work).text;
    expect(log).toMatch(/Couldn't run Vitest: .*ENOENT/);
    expect(log).toContain('No failure was named in the output');
    expect(out.text()).toContain('Full log:');
  });

  it('uses WIRESCRY_SUITE_LOG_DIR when no folder is given', async () => {
    const cwd = await project({ 'ok.test.js': PASSING });
    const dir = path.join(work, 'from-env');
    expect(
      await runSuite(['--globals'], {
        cwd,
        env: { ...cleanEnv(), WIRESCRY_SUITE_LOG_DIR: dir },
        out: collector(),
        err: collector(),
      }),
    ).toBe(0);
    expect(logsIn(dir)).toHaveLength(1);
  });

  it("keeps Vitest's totals and marks from stdout when a test prints look-alikes to stderr", async () => {
    const cwd = await project({
      'ok.test.js': `it('prints', () => { console.error('Tests  9 passed (9)'); console.error(' × ghost 1ms'); });\n`,
    });
    expect(
      await runSuite(['--globals'], {
        cwd,
        env: cleanEnv(),
        logDir: work,
        out: collector(),
        err: collector(),
      }),
    ).toBe(0);
    const log = onlyLog(work).text;
    // The look-alike is in the log, from stderr, but the summary has the real totals.
    expect(log).toContain('Tests  9 passed (9)');
    const summary = log.slice(log.indexOf('test:full summary'));
    expect(summary).toContain('Tests  1 passed (1)');
    expect(summary).not.toContain('9 passed');
    // A × look-alike on stderr isn't taken for a failed test, wherever it arrived.
    expect(summary).not.toContain('ghost');
  });

  it("names the failures too when Vitest runs under an AI agent and uses its 'minimal' reporter", async () => {
    const cwd = await project({ 'ok.test.js': PASSING + FAILING, 'hook.test.js': HOOK });
    const out = collector();
    const code = await runSuite(['--globals'], {
      cwd,
      env: { ...cleanEnv(), CLAUDECODE: '1' },
      logDir: work,
      out,
      err: collector(),
    });
    expect(code).toBe(1);
    const log = onlyLog(work).text;
    const summary = log.slice(log.indexOf('test:full summary'));
    expect(summary).toContain('Failed (2):');
    expect(summary).toContain('t/ok.test.js > group > fails here\n      Error: boom one');
    expect(summary).toContain('t/hook.test.js > hooked\n      Error: hook broke');
    expect(summary).toContain('Tests  1 failed | 1 passed | 1 skipped (3)');
  });
});

describe('runSuite, the less common paths', () => {
  it('lists failures marked before an interrupted run, and unhandled errors without details', () => {
    const text = footer({
      code: 130,
      signal: null,
      interrupted: true,
      seconds: 1,
      summary: {
        totals: [],
        failures: [],
        unhandledCount: 2,
        unhandled: [{ kind: 'Unhandled Rejection', message: '', file: undefined }],
        marked: ['t/a.test.ts > breaks'],
      },
      logFile: 'x',
    });
    expect(text).toContain('Marked failed before the run ended (1):\n  t/a.test.ts > breaks');
    expect(text).toContain('Unhandled errors (2):\n  Unhandled Rejection\n');
    expect(text).not.toContain('No failure was named');
  });

  it('a FAIL as the last line has no message, and a × before any file is listed alone', () => {
    expect(summarize(['⎯⎯ Failed Suites 1 ⎯⎯', ' FAIL  t/a.test.ts > x']).failures).toEqual([
      { name: 't/a.test.ts > x', message: '' },
    ]);
    expect(summarize(['   × lonely']).marked).toEqual(['lonely']);
  });

  it('logs the commit and uncommitted changes when run in a repository', async () => {
    const cwd = await project({ 'ok.test.js': PASSING });
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
    git('init', '-q', '-b', 'topic/x');
    git('add', '.');
    git('commit', '-qm', 'one');
    writeFileSync(path.join(cwd, 'new.txt'), 'x');
    const sha = git('rev-parse', '--short=12', 'HEAD').stdout.trim();
    const logDir = path.join(work, 'logs');
    expect(
      await runSuite(['--globals'], { cwd, env: cleanEnv(), logDir, out: collector(), err: collector() }),
    ).toBe(0);
    const { name, text } = onlyLog(logDir);
    expect(name).toMatch(new RegExp(`-topic-x-${sha}-dirty\\.log$`));
    expect(text).toContain(`git: topic/x ${sha} (uncommitted changes)`);
  });

  it('writes to test-results/ in the checkout by default', async () => {
    const out = collector();
    const env = cleanEnv();
    delete env.WIRESCRY_SUITE_LOG_DIR;
    expect(await runSuite([], { cwd: path.join(work, 'missing'), env, out, err: collector() })).toBe(1);
    const file = /Full log: (.+)/.exec(out.text())?.[1] ?? '';
    try {
      expect(path.dirname(file)).toBe(path.join(repo, 'test-results'));
      expect(existsSync(file)).toBe(true);
    } finally {
      await rm(file, { force: true });
    }
  });

  it("logs why when Vitest can't be started at all (a bad environment value), and returns 1", async () => {
    const out = collector();
    const env = { ...cleanEnv(), BAD: 'a\u0000b' };
    expect(await runSuite([], { cwd: work, env, logDir: work, out, err: collector() })).toBe(1);
    expect(onlyLog(work).text).toMatch(/Couldn't run Vitest: .*BAD/);
  });

  /**
   * Runs a 6-second test, sends `signal` from a stand-in for process signals, and returns the log.
   * Vitest leaves the test to finish in its worker, so it's kept short.
   */
  async function signalled(signal: NodeJS.Signals) {
    const cwd = await project({
      'slow.test.js': `it('slow', async () => { await new Promise((r) => setTimeout(r, 6_000)); }, 60_000);\n`,
    });
    const signals = new EventEmitter();
    const out = collector();
    const running = runSuite(['--globals'], {
      cwd,
      env: cleanEnv(),
      logDir: work,
      out,
      err: collector(),
      signalSource: signals,
    });
    // Vitest may color its banner: match it without colors.
    await expect.poll(() => stripAnsi(out.text()).includes(' RUN  v'), { timeout: 15_000 }).toBe(true);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(signals.listenerCount('SIGINT')).toBe(1);
    // SIGINT alone doesn't stop Vitest: Ctrl-C reaches it from the terminal.
    signals.emit('SIGINT', 'SIGINT');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(out.text()).not.toContain('test:full summary');
    signals.emit(signal, signal);
    const code = await running;
    // Its listeners are gone once Vitest has exited.
    expect(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => signals.listenerCount(s))).toEqual([0, 0, 0]);
    return { code, log: onlyLog(work).text };
  }

  // On Windows a signal to Vitest ends it at once, without stopping its workers.
  it.skipIf(process.platform === 'win32')(
    'passes SIGTERM on to Vitest and keeps the summary; SIGINT is left to the terminal',
    async () => {
      const { code, log } = await signalled('SIGTERM');
      expect(code).toBe(143);
      expect(log).toContain('Vitest: exit code 143 (interrupted)');
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'passes SIGHUP on as SIGTERM, which Vitest handles, so it exits with its code',
    async () => {
      const { code, log } = await signalled('SIGHUP');
      expect(code).toBe(143);
      expect(log).toContain('Vitest: exit code 143 (interrupted)');
      expect(log).not.toContain('stopped by SIGHUP');
    },
    30_000,
  );

  it('finishes, with the summary in the log, when writing to the terminal throws', async () => {
    const cwd = await project({ 'ok.test.js': PASSING });
    let calls = 0;
    const throwing = {
      write: () => {
        calls++;
        throw new Error('write EPIPE');
      },
    };
    expect(
      await runSuite(['--globals'], { cwd, env: cleanEnv(), logDir: work, out: throwing, err: throwing }),
    ).toBe(0);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(2);
    expect(onlyLog(work).text).toMatch(/Tests {2}1 passed \(1\)\nFull log: .+\.log\n$/);
  });

  it('keeps logging when the terminal goes away, and the log still ends with the summary', async () => {
    const cwd = await project({ 'ok.test.js': PASSING + FAILING });
    let writes = 0;
    const gone = new Writable({
      write(_chunk, _enc, done) {
        writes++;
        done(new Error('write EPIPE'));
      },
    });
    const code = await runSuite(['--globals'], { cwd, env: cleanEnv(), logDir: work, out: gone, err: gone });
    expect(code).toBe(1);
    expect(writes).toBe(1);
    const log = onlyLog(work).text;
    expect(log).toContain('t/ok.test.js > group > fails here\n      Error: boom one');
    expect(log).toMatch(/Full log: .+\.log\n$/);
  });
});

describe.skipIf(process.platform === 'win32')('the script, stopped while running', () => {
  const SLOW = `it('slow', async () => { await new Promise((r) => setTimeout(r, 30_000)); }, 60_000);\n`;

  /** Starts the script in its own process group, waits for Vitest to start, then signals. */
  async function stopWith(signal: NodeJS.Signals, group: boolean) {
    const cwd = await project({ 'slow.test.js': SLOW, 'ok.test.js': PASSING });
    const logDir = path.join(work, 'logs');
    const child = spawn(process.execPath, [script, '--globals'], {
      cwd,
      env: { ...cleanEnv(), WIRESCRY_SUITE_LOG_DIR: logDir },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let seen = '';
    child.stdout.on('data', (c) => (seen += String(c)));
    child.stderr.on('data', () => {});
    const closed = new Promise<number | null>((r) => child.on('close', (c) => r(c)));
    let code: number | null;
    try {
      await expect.poll(() => stripAnsi(seen).includes(' RUN  v'), { timeout: 15_000 }).toBe(true);
      // Let Vitest start the tests.
      await new Promise((r) => setTimeout(r, 1_500));
      process.kill(group ? -child.pid! : child.pid!, signal);
      code = await closed;
    } finally {
      // Never leave the script and its 30-second test running.
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    const log = onlyLog(logDir).text;
    return { code, log, seen };
  }

  it('Ctrl-C (SIGINT to the group): Vitest stops, and the log still ends with the summary', async () => {
    const { code, log, seen } = await stopWith('SIGINT', true);
    expect(code).not.toBe(0);
    expect(log).toContain('(interrupted)');
    expect(log).toContain(' RUN  v');
    expect(log).toMatch(/Full log: .+\.log\n$/);
    expect(seen).toContain('Full log:');
  }, 30_000);

  it('SIGTERM to the script alone is passed on to Vitest, and the summary is written', async () => {
    const { code, log } = await stopWith('SIGTERM', false);
    expect(code).not.toBe(0);
    expect(log).toContain('(interrupted)');
    expect(log).toMatch(/Full log: .+\.log\n$/);
  }, 30_000);
});

it('test-results/ is ignored by git', () => {
  const result = spawnSync('git', ['check-ignore', '-q', 'test-results/suite-x.log'], { cwd: repo });
  expect(result.status).toBe(0);
  expect(existsSync(path.join(repo, 'scripts', 'test-full.d.mts'))).toBe(true);
});
