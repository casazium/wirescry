import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_FILES } from '../src/backend/docker/container';

// Some file systems (SMB shares, exFAT) refuse chmod. The container files are still written, and
// the backend still starts: a container that can't read them is better than no proxy.
const refuse = vi.hoisted(() => ({ on: false, calls: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    chmod: async (file: Parameters<typeof real.chmod>[0], mode: Parameters<typeof real.chmod>[1]) => {
      refuse.calls.push(String(file));
      if (refuse.on)
        throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' });
      return real.chmod(file, mode);
    },
  };
});
const { writeTerminalConfig } = await import('../src/backend/ca-bundle');

const caCert = tls.rootCertificates[0]!;

describe('when chmod is refused', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-chmod-'));
    refuse.calls = [];
  });
  afterEach(async () => {
    refuse.on = false;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('still writes every file, and logs each refusal', async () => {
    refuse.on = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    expect(await readFile(path.join(containerDir, CONTAINER_FILES.ca), 'utf8')).toBe(caCert.trim() + '\n');
    expect((await readFile(path.join(containerDir, CONTAINER_FILES.javaTrustStore))).length).toBeGreaterThan(
      100,
    );
    // 3 folders and 4 files, each tried and each logged.
    expect(refuse.calls).toHaveLength(7);
    const logged = errors.mock.calls.filter((c) => String(c[0]).includes('readable by containers'));
    expect(logged).toHaveLength(7);
  });

  it('sets every folder and file when chmod works', async () => {
    const { containerDir } = await writeTerminalConfig(dir, caCert);
    const expected = [
      containerDir,
      path.join(containerDir, CONTAINER_FILES.phpDir),
      path.dirname(path.join(containerDir, CONTAINER_FILES.javaTrustStore)),
      path.join(containerDir, CONTAINER_FILES.ca),
      path.join(containerDir, CONTAINER_FILES.bundle),
      path.join(containerDir, CONTAINER_FILES.phpDir, 'wirescry.ini'),
      path.join(containerDir, CONTAINER_FILES.javaTrustStore),
    ];
    expect([...refuse.calls].sort()).toEqual(expected.sort());
  });
});
