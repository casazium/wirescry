#!/usr/bin/env node
// Runs the test suite and keeps its whole output, so a failure can always be looked up later.
//
//   npm run test:full                         # the whole suite
//   npm run test:full -- test/foo.test.ts     # arguments go to `vitest run`
//
// Output shows as usual and also goes to test-results/suite-<UTC time>-<branch>-<commit>.log
// (WIRESCRY_SUITE_LOG_DIR picks another folder). The log starts with where and what was run and
// ends with a summary read from the output itself: Vitest's totals, each FAIL line with the first
// line of its error, and any unhandled errors. Reading the output, not Vitest's JSON report, keeps
// failures the JSON leaves out (errors thrown outside a test, a failed beforeAll) and works when
// the run is interrupted. Old logs are never deleted.
//
// Ctrl-C stops Vitest as usual and the summary is still written. On Windows, a SIGTERM to this
// script ends it at once, without a summary.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VITEST = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');

// CSI sequences (colors, cursor moves) and OSC sequences (links, titles).
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** `text` without terminal escape sequences. */
export function stripAnsi(text) {
  return text.replace(ANSI, '');
}

/** The branch, commit and whether there are uncommitted changes, from git in `cwd`. */
export function gitInfo(cwd) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const sha = git('rev-parse', '--short=12', 'HEAD');
  if (sha === undefined) return { branch: 'nogit', sha: undefined, dirty: false };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const status = git('status', '--porcelain');
  return {
    branch: branch === undefined || branch === 'HEAD' ? 'detached' : branch,
    sha,
    dirty: status !== undefined && status !== '',
  };
}

/** The run's file name, without extension: safe on every OS and sorted by time. */
export function runName(date, { branch, sha, dirty }) {
  const time = date
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replaceAll(':', '-');
  const safeBranch = branch.replace(/[^A-Za-z0-9._-]+/g, '-');
  return ['suite', time, safeBranch, sha, dirty ? 'dirty' : undefined].filter(Boolean).join('-');
}

/** Opens a new file for `name` in `dir` without replacing one: `name.log`, else `name-2.log`, … */
export function openNew(dir, name) {
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${name}${n === 1 ? '' : `-${n}`}.log`);
    try {
      return { file, fd: openSync(file, 'wx') };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
}

/**
 * Splits a stream's chunks into whole lines. Bytes of one character, or of one escape sequence,
 * can arrive in two chunks; nothing is passed on until its line is complete.
 */
export function lineSplitter(onLine) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const take = (text) => {
    pending += text;
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      onLine(pending.slice(0, end).replace(/\r$/, ''));
      pending = pending.slice(end + 1);
    }
  };
  return {
    write: (chunk) => take(decoder.write(chunk)),
    end: () => {
      take(decoder.end());
      if (pending !== '') onLine(pending);
      pending = '';
    },
  };
}

const TOTALS = /^\s*(Test Files|Tests|Errors)\s{2,}\S/;
const FAIL = /^\s*FAIL\s+(.+)$/;
const FAILED_MARK = /^\s*×\s+(.+?)(?:\s+\d+ms)?$/;
// A file's line, after a project name if there are projects: ` ❯ |node| test/a.test.ts (3 tests | 1 failed)`.
const FILE_MARK = /^\s*❯\s+(?:\|[^|]+\|\s+)?(\S+\.(?:[cm]?[jt]sx?))\s+\(/;
const UNHANDLED = /^\s*Vitest caught (\d+) unhandled errors? during the test run/;
const UNHANDLED_KIND =
  /^\s*⎯+\s*(Uncaught Exception|Unhandled Rejection|Unhandled Error|Unhandled Source Error)\s*⎯+\s*$/;
const ORIGIN = /^\s*This error originated in "([^"]+)" test file/;
const RULE = /^\s*⎯/;
// Vitest's report of failures starts with one of these; FAIL lines before it are a test's own output.
const REPORT = /^\s*⎯+\s*Failed (?:Tests|Suites) \d+\s*⎯+\s*$/;

/**
 * The first line after `lines[i]` that isn't empty, or ''. Tests that failed with the same error
 * have their FAIL lines one after another and the error once, after the last of them.
 */
function nextText(lines, i) {
  for (let j = i + 1; j < lines.length; j++) {
    if (RULE.test(lines[j])) return '';
    if (FAIL.test(lines[j])) continue;
    if (lines[j].trim() !== '') return lines[j].trim();
  }
  return '';
}

/**
 * What the run's output says happened: Vitest's totals lines, each failure it reported with the
 * first line of its error, and any unhandled errors. If the run ended before Vitest's report (no
 * FAIL lines), the tests marked × as they finished are listed instead.
 */
export function summarize(lines) {
  let totals = [];
  let inReport = false;
  const failures = [];
  const seen = new Set();
  const unhandled = [];
  let unhandledCount = 0;
  const marked = [];
  let file;
  // The last line with text before this one. Vitest's FAIL lines follow a rule or another FAIL
  // line; one anywhere else is part of an error message or a test's output.
  let previous = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const before = previous;
    if (line.trim() !== '') previous = line;
    let m;
    // The totals are the last block starting with Test Files; a test may print look-alikes earlier.
    if (TOTALS.test(line))
      totals = line.trim().startsWith('Test Files') ? [line.trim()] : [...totals, line.trim()];
    else if (REPORT.test(line)) inReport = true;
    else if (inReport && (RULE.test(before) || FAIL.test(before)) && (m = FAIL.exec(line))) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        failures.push({ name: m[1], message: nextText(lines, i) });
      }
    } else if ((m = UNHANDLED.exec(line))) unhandledCount = Number(m[1]);
    else if ((m = UNHANDLED_KIND.exec(line)))
      unhandled.push({ kind: m[1], message: nextText(lines, i), file: undefined });
    else if ((m = ORIGIN.exec(line)) && unhandled.length > 0) unhandled[unhandled.length - 1].file = m[1];
    else if ((m = FILE_MARK.exec(line))) file = m[1];
    else if ((m = FAILED_MARK.exec(line))) marked.push(file ? `${file} > ${m[1]}` : m[1]);
  }
  return {
    totals,
    failures,
    unhandledCount: Math.max(unhandledCount, unhandled.length),
    unhandled,
    marked: failures.length === 0 ? marked : [],
  };
}

/**
 * The summary of a run from its two streams, each read on its own: lines from stdout and stderr
 * arrive through separate pipes, and a stdout line can land in the middle of the report on
 * stderr. Vitest prints its totals and × marks on stdout, its report and unhandled errors on
 * stderr.
 */
export function summarizeStreams(outLines, errLines) {
  const o = summarize(outLines);
  const e = summarize(errLines);
  const failures = [...e.failures];
  for (const f of o.failures) if (!failures.some((g) => g.name === f.name)) failures.push(f);
  const unhandled = [...e.unhandled, ...o.unhandled];
  return {
    // Vitest prints its totals only on stdout: a totals line on stderr is a test's own output.
    totals: o.totals,
    failures,
    unhandledCount: e.unhandledCount + o.unhandledCount,
    unhandled,
    marked: failures.length === 0 ? o.marked : [],
  };
}

/** The summary lines written at the end of the log and shown in the terminal. */
export function footer({ code, signal, interrupted, seconds, summary, logFile }) {
  const out = ['', '──── test:full summary ────'];
  const how = signal ? `stopped by ${signal}` : `exit code ${code}`;
  out.push(`Vitest: ${how}${interrupted ? ' (interrupted)' : ''}, ${seconds.toFixed(1)} s`);
  if (summary.totals.length > 0) out.push(...summary.totals);
  else out.push('Vitest printed no totals: the run ended before its report.');
  if (summary.failures.length > 0) {
    out.push(`Failed (${summary.failures.length}):`);
    for (const f of summary.failures) out.push(`  ${f.name}${f.message ? `\n      ${f.message}` : ''}`);
  }
  if (summary.marked.length > 0) {
    out.push(`Marked failed before the run ended (${summary.marked.length}):`);
    for (const name of summary.marked) out.push(`  ${name}`);
  }
  if (summary.unhandledCount > 0) {
    out.push(`Unhandled errors (${summary.unhandledCount}):`);
    for (const u of summary.unhandled) {
      out.push(`  ${u.kind}${u.file ? ` in ${u.file}` : ''}${u.message ? `: ${u.message}` : ''}`);
    }
  }
  const named = summary.failures.length + summary.marked.length + summary.unhandledCount;
  if ((code !== 0 || signal) && named === 0) {
    out.push('No failure was named in the output: see the log above.');
  }
  out.push(`Full log: ${logFile}`);
  return out.join('\n') + '\n';
}

/**
 * Writes to `stream` until it fails, then stops: when the terminal goes away, or output is piped
 * to `head`, the run carries on and the log is still complete.
 */
export function shower(stream) {
  let open = true;
  stream.on?.('error', () => (open = false));
  return (chunk) => {
    if (!open) return;
    try {
      stream.write(chunk);
    } catch {
      open = false;
    }
  };
}

/** Runs `vitest run <args>` in `cwd`, showing and logging its output. Resolves to its exit code. */
export async function runSuite(
  args,
  {
    cwd = process.cwd(),
    env = process.env,
    logDir,
    out = process.stdout,
    err = process.stderr,
    now = () => new Date(),
    // Where SIGINT, SIGTERM and SIGHUP come from; tests pass their own.
    signalSource = process,
  } = {},
) {
  const dir = logDir ?? env.WIRESCRY_SUITE_LOG_DIR ?? path.join(root, 'test-results');
  mkdirSync(dir, { recursive: true });
  const started = now();
  const git = gitInfo(cwd);
  const { file: logFile, fd } = openNew(dir, runName(started, git));
  // Each stream's lines, kept apart for the summary; the log has them in arrival order.
  const outLines = [];
  const errLines = [];
  const log = (line, into) => {
    const plain = stripAnsi(line);
    into?.push(plain);
    writeSync(fd, plain + '\n');
  };
  const command = [process.execPath, VITEST, 'run', ...args];
  log(`test:full started ${started.toISOString()}`);
  log(`folder: ${cwd}`);
  log(`git: ${git.branch} ${git.sha ?? '-'}${git.dirty ? ' (uncommitted changes)' : ''}`);
  log(`node: ${process.version}`);
  log(`command: ${command.map((a) => JSON.stringify(a)).join(' ')}`);
  log('');

  const showOut = shower(out);
  const showErr = shower(err);
  let interrupted = false;
  const result = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(command[0], command.slice(1), { cwd, env, stdio: ['inherit', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 1, signal: null, error });
      return;
    }
    const forward = (signal) => {
      interrupted = true;
      // Ctrl-C reaches Vitest from the terminal already; other signals are passed on, SIGHUP as
      // SIGTERM, which Vitest handles (exit code 143). Signalled any way, Vitest leaves a test
      // that's running to finish in its worker, as it does when run on its own.
      if (signal !== 'SIGINT') child.kill(signal === 'SIGHUP' ? 'SIGTERM' : signal);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const s of signals) signalSource.on(s, forward);
    const stdout = lineSplitter((line) => log(line, outLines));
    const stderr = lineSplitter((line) => log(line, errLines));
    child.stdout.on('data', (chunk) => {
      showOut(chunk);
      stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      showErr(chunk);
      stderr.write(chunk);
    });
    let spawnError;
    child.on('error', (error) => (spawnError = error));
    child.on('close', (code, signal) => {
      for (const s of signals) signalSource.off(s, forward);
      stdout.end();
      stderr.end();
      resolve({ code: code ?? 1, signal, error: spawnError });
    });
  });
  if (result.error) log(`Couldn't run Vitest: ${result.error.message}`);
  const seconds = (now().getTime() - started.getTime()) / 1000;
  const text = footer({
    code: result.error ? 1 : result.code,
    signal: result.signal,
    interrupted,
    seconds,
    summary: summarizeStreams(outLines, errLines),
    logFile,
  });
  writeSync(fd, text);
  closeSync(fd);
  showOut(text);
  return result.signal || result.error ? 1 : result.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runSuite(process.argv.slice(2));
}
