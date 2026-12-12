/**
 * Compiles a small stand-in for Pro's backend to V8 bytecode with this Electron and loads it as the
 * app does (scripts/pro-bytecode). An Electron update can change what V8 accepts: 45.6.1 began to
 * check a hash of the source, so Pro's bytecode no longer loaded. Pull requests never build Pro, so
 * without this only a release build would find out. On Linux, run under xvfb-run.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import backendV8Flags from '../src/shared/backend-v8-flags.json';
import bytecodeV8Flags from '../src/shared/bytecode-v8-flags.json';

const electron = createRequire(import.meta.url)('electron') as unknown as string;
const scripts = path.resolve(import.meta.dirname, '../scripts/pro-bytecode');
const FLAGS = [...backendV8Flags, ...bytecodeV8Flags];
const BASE = 'pro-test';

let dir: string;
let jsc: string;
let compiled: Buffer;

/** Runs Electron with a script, as compile.mjs does: without variables that change how it runs. */
function run(...args: string[]): { status: number | null; output: string } {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== 'NODE_OPTIONS' && !/^ELECTRON_/i.test(key)),
  );
  const sandbox = process.platform === 'linux' ? ['--no-sandbox'] : [];
  const result = spawnSync(electron, [...sandbox, `--user-data-dir=${path.join(dir, 'data')}`, ...args], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

/**
 * Loads the bytecode in a utility process started with `flags`, as the backend is. What it said
 * comes back in a file: Electron's output may not reach its parent on Windows.
 */
async function load(flags: string[]): Promise<string> {
  const said = path.join(dir, 'said.txt');
  await rm(said, { force: true });
  const { status, output } = run(path.join(dir, 'main.cjs'), JSON.stringify(flags));
  expect(status, output).toBe(0);
  return readFile(said, 'utf8');
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-bytecode-'));
  jsc = path.join(dir, `${BASE}.${process.arch}.jsc`);
  const source = path.join(dir, 'source.js');
  await writeFile(
    source,
    `function greet(name) { return 'hello ' + name; }
     module.exports = { backendPlugins: [function () { return greet(require('node:path').basename('/a/pro')); }] };`,
  );
  const loader = await readFile(path.join(scripts, 'loader.cjs'), 'utf8');
  await writeFile(
    path.join(dir, `${BASE}.js`),
    loader.replaceAll('__JSC_BASE__', BASE).replaceAll('__V8_FLAGS__', JSON.stringify(FLAGS)),
  );
  await writeFile(
    path.join(dir, 'child.cjs'),
    `const said = [];
     console.error = (line) => said.push(line);
     const { backendPlugins } = require('./${BASE}.js');
     said.push(backendPlugins.length ? 'Pro says ' + backendPlugins[0]() : 'no Pro');
     require('node:fs').writeFileSync(require('node:path').join(__dirname, 'said.txt'), said.join('\\n'));
     // A utility process doesn't exit by itself.
     process.exit(0);`,
  );
  await writeFile(
    path.join(dir, 'main.cjs'),
    `const { app, utilityProcess } = require('electron');
     app.dock?.hide();
     app.whenReady().then(() => {
       const flags = JSON.parse(process.argv.at(-1));
       utilityProcess
         .fork(require('node:path').join(__dirname, 'child.cjs'), [], {
           stdio: 'inherit',
           execArgv: ['--js-flags=' + flags.join(' ')],
         })
         .on('exit', (code) => app.exit(code));
     });`,
  );
  const result = run(path.join(scripts, 'electron-main.cjs'), source, jsc);
  expect(result.status, result.output).toBe(0);
  compiled = await readFile(jsc);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

it('compiles to bytecode without the source, which loads and runs with the backend’s V8 flags', async () => {
  expect(compiled.toString('latin1')).not.toContain('function greet');
  expect(await load(FLAGS)).toBe('Pro says hello pro');
});

it('turns Pro off, with the reason, when a V8 flag is missing', async () => {
  const output = await load(backendV8Flags);
  expect(output).toContain(`the backend was started without the V8 flags ${bytecodeV8Flags.join(' ')}`);
  expect(output).toContain('no Pro');
});

it('turns Pro off when V8 rejects the bytecode', async () => {
  // One more character of source than was compiled.
  const other = Buffer.from(compiled);
  other.writeUInt32LE(other.readUInt32LE(8) + 1, 8);
  await writeFile(jsc, other);
  try {
    const output = await load(FLAGS);
    expect(output).toContain('V8 rejected the Pro bytecode');
    expect(output).toContain('no Pro');
  } finally {
    await writeFile(jsc, compiled);
  }
});
