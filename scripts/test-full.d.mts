/** Types for scripts/test-full.mjs, which tests import. */
import type { Writable } from 'node:stream';

export interface GitInfo {
  branch: string;
  sha: string | undefined;
  dirty: boolean;
}
export interface Summary {
  totals: string[];
  failures: { name: string; message: string }[];
  unhandledCount: number;
  unhandled: { kind: string; message: string; file: string | undefined }[];
  marked: string[];
}

/** The Vitest entry point the script runs, from this checkout's node_modules. */
export declare const VITEST: string;
/** `text` without terminal escape sequences. */
export declare function stripAnsi(text: string): string;
/** The branch, commit and whether there are uncommitted changes, from git in `cwd`. */
export declare function gitInfo(cwd: string): GitInfo;
/** The run's file name, without extension. */
export declare function runName(date: Date, git: GitInfo): string;
/** Opens a new log file in `dir` without replacing one. */
export declare function openNew(dir: string, name: string): { file: string; fd: number };
/** Splits a stream's chunks into whole lines. */
export declare function lineSplitter(onLine: (line: string) => void): {
  write: (chunk: Buffer | string) => void;
  end: () => void;
};
/** What the run's output says happened. */
export declare function summarize(lines: string[]): Summary;
/** The summary from stdout and stderr, each read on its own, then combined. */
export declare function summarizeStreams(outLines: string[], errLines: string[]): Summary;
/** The summary lines written at the end of the log and shown in the terminal. */
export declare function footer(options: {
  code: number;
  signal: NodeJS.Signals | null;
  interrupted: boolean;
  seconds: number;
  summary: Summary;
  logFile: string;
}): string;
/** Writes to `stream` until it fails, then stops. */
export declare function shower(
  stream: Pick<Writable, 'write'> & Partial<Pick<Writable, 'on'>>,
): (chunk: Buffer | string) => void;
/** Runs `vitest run <args>`, showing and logging its output. Resolves to its exit code. */
export declare function runSuite(
  args: string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    logDir?: string;
    out?: Pick<Writable, 'write'> & Partial<Pick<Writable, 'on'>>;
    err?: Pick<Writable, 'write'> & Partial<Pick<Writable, 'on'>>;
    now?: () => Date;
    signalSource?: Pick<NodeJS.EventEmitter, 'on' | 'off'>;
  },
): Promise<number>;
