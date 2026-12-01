import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeTerminalConfig } from '../src/backend/ca-bundle';
import { CONTAINER_FILES } from '../src/backend/docker/container';

// Docker containers see the folder Wirescry mounts at /run/wirescry with the host's owner and modes.
// A container running as another non-root user can read it only if it's readable by everyone,
// whatever the host user's umask (027 is common on hardened Linux, and Ubuntu 26.04's default here).
// Setting process.umask needs vitest's forks pool (the default); worker threads can't set it.

const posix = process.platform !== 'win32';
const caCert = tls.rootCertificates[0]!;
const mode = async (file: string): Promise<number> => (await stat(file)).mode & 0o777;

describe.runIf(posix)('the container config folder is readable by everyone', () => {
  let dir: string;
  let umask: number;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-modes-'));
    umask = process.umask();
  });
  afterEach(async () => {
    process.umask(umask);
    await rm(dir, { recursive: true, force: true });
  });

  const containerFiles = (containerDir: string): string[] => [
    path.join(containerDir, CONTAINER_FILES.ca),
    path.join(containerDir, CONTAINER_FILES.bundle),
    path.join(containerDir, CONTAINER_FILES.phpDir, 'wirescry.ini'),
    path.join(containerDir, CONTAINER_FILES.javaTrustStore),
  ];
  const containerFolders = (containerDir: string): string[] => [
    containerDir,
    path.join(containerDir, CONTAINER_FILES.phpDir),
    path.dirname(path.join(containerDir, CONTAINER_FILES.javaTrustStore)),
  ];

  it('writes 0644 files and 0755 folders under a 027 umask', async () => {
    process.umask(0o027);
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    for (const file of containerFiles(containerDir)) expect([file, await mode(file)]).toEqual([file, 0o644]);
    for (const folder of containerFolders(containerDir)) {
      expect([folder, await mode(folder)]).toEqual([folder, 0o755]);
    }
  });

  it('writes the same modes under a 077 umask', async () => {
    process.umask(0o077);
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    for (const file of containerFiles(containerDir)) expect(await mode(file)).toBe(0o644);
    for (const folder of containerFolders(containerDir)) expect(await mode(folder)).toBe(0o755);
  });

  it('repairs files and folders an older version left unreadable', async () => {
    process.umask(0o027);
    const first = await writeTerminalConfig(dir, caCert);
    for (const file of containerFiles(first.containerDir)) await chmod(file, 0o600);
    for (const folder of containerFolders(first.containerDir)) await chmod(folder, 0o700);
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    for (const file of containerFiles(containerDir)) expect(await mode(file)).toBe(0o644);
    for (const folder of containerFolders(containerDir)) expect(await mode(folder)).toBe(0o755);
  });

  it('leaves the data folder and its other files as they were', async () => {
    process.umask(0o027);
    await chmod(dir, 0o700);
    const key = path.join(dir, 'ca.key');
    await writeFile(key, 'private', { mode: 0o600 });
    const other = path.join(dir, 'terminal-config', 'env');
    await mkdir(other, { recursive: true, mode: 0o700 });
    await chmod(other, 0o700);
    await writeTerminalConfig(dir, caCert);
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(key)).toBe(0o600);
    expect(await mode(other)).toBe(0o700);
  });
});

// These run on every system, Windows included, where chmod only clears the read-only flag.
describe('the container config folder', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-config-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('still writes the right contents', async () => {
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    expect(await readFile(path.join(containerDir, CONTAINER_FILES.ca), 'utf8')).toBe(caCert.trim() + '\n');
    const bundle = await readFile(path.join(containerDir, CONTAINER_FILES.bundle), 'utf8');
    expect(bundle.startsWith(caCert.trim() + '\n')).toBe(true);
    expect(await readFile(path.join(containerDir, CONTAINER_FILES.phpDir, 'wirescry.ini'), 'utf8')).toContain(
      '/run/wirescry/ca-bundle.pem',
    );
    expect((await readFile(path.join(containerDir, CONTAINER_FILES.javaTrustStore))).length).toBeGreaterThan(
      100,
    );
  });

  it('holds only the four container files, and no private key', async () => {
    await writeFile(path.join(dir, 'ca.key'), '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n');
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    const found: string[] = [];
    const walk = async (folder: string): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) await walk(full);
        else found.push(path.relative(containerDir, full).split(path.sep).join('/'));
      }
    };
    await walk(containerDir);
    expect(found.sort()).toEqual(
      [
        CONTAINER_FILES.ca,
        CONTAINER_FILES.bundle,
        `${CONTAINER_FILES.phpDir}/wirescry.ini`,
        CONTAINER_FILES.javaTrustStore,
      ].sort(),
    );
    for (const file of found) {
      expect(await readFile(path.join(containerDir, file), 'latin1')).not.toContain('PRIVATE KEY');
    }
  });

  it('fails when a container file cannot be written, rather than leaving it half set up', async () => {
    // A folder where the bundle file should be: writing it fails.
    await mkdir(path.join(dir, 'docker-config', CONTAINER_FILES.bundle), { recursive: true });
    await expect(writeTerminalConfig(dir, caCert)).rejects.toThrow();
  });
});
