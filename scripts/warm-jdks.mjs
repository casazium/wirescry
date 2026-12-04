#!/usr/bin/env node
// Reads every file of each JDK the Java agent's tests run on (WIRESCRY_JAVA_TARGETS), once, and
// says how long each took.
//
//   node scripts/warm-jdks.mjs
//
// CI runs it on Windows before the tests. There, the first program on a JDK has sometimes stalled
// for minutes before printing anything, with no agent loaded, and jstack from the same JDK timed out
// too; the next programs on that JDK were slow, then normal. Each time it was Java 11, the first
// full program on it in the job (`java -version`, which reads little of the JDK, had been quick).
// The suspected cause is slow first reads of the JDK from the image's disk. If so, they happen in
// this step instead of in a test. Either way, the times it prints say whether reading was slow.
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHUNK = 1024 * 1024;

/** The JDK folder a java executable is in: `<home>/bin/java`. */
export function homeOf(java) {
  return path.dirname(path.dirname(java));
}

/** The java executables in WIRESCRY_JAVA_TARGETS, as the tests read it. */
export function targetsFrom(env) {
  return (env.WIRESCRY_JAVA_TARGETS ?? '').split(path.delimiter).filter(Boolean);
}

/**
 * The regular files under `folder`, in every folder below it. Links aren't followed: a recursive
 * `readdir` would go into a linked folder, possibly outside the JDK.
 */
async function filesUnder(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/** Reads every regular file under `home` to its end. Files that can't be read are counted, not thrown. */
export async function readAll(home) {
  const buffer = Buffer.alloc(CHUNK);
  let files = 0;
  let bytes = 0;
  let unreadable = 0;
  for (const file of await filesUnder(home)) {
    let handle;
    try {
      handle = await open(file, 'r');
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, CHUNK, null);
        if (bytesRead === 0) break;
        bytes += bytesRead;
      }
      files++;
    } catch {
      unreadable++;
    } finally {
      await handle?.close();
    }
  }
  return { files, bytes, unreadable };
}

/** Reads each java's JDK in turn and logs one line for each. Never throws: it only warms. */
export async function warm(javas, log = console.log, now = () => performance.now()) {
  for (const java of javas) {
    const home = homeOf(java);
    const start = now();
    try {
      const { files, bytes, unreadable } = await readAll(home);
      const seconds = ((now() - start) / 1000).toFixed(1);
      const mb = (bytes / (1024 * 1024)).toFixed(0);
      log(
        `${home}: ${files} files, ${mb} MB in ${seconds} s${unreadable ? `; ${unreadable} unreadable` : ''}`,
      );
    } catch (error) {
      log(`${home}: not read (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const javas = targetsFrom(process.env);
  if (javas.length === 0) console.log('No JDKs in WIRESCRY_JAVA_TARGETS.');
  await warm(javas);
}
