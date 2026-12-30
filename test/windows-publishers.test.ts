/**
 * Who a signed Windows build accepts updates from (windowsPublishers in electron-builder.cjs),
 * checked with the updater's own signature check. Only PowerShell's answer is made up.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process') as { execFile: unknown };
const { verifySignature } = require('electron-updater/out/windowsExecutableCodeSignatureVerifier.js') as {
  verifySignature(names: string[], file: string, logger: object): Promise<string | null>;
};

const CASAZIUM = 'CN=Casazium, O=Casazium, L=Merrimack, S=New Hampshire, C=US';
const ROBERT_CASAZZA = 'CN=Robert Casazza, O=Robert Casazza, L=Merrimack, S=nh, C=US';
/** What every release up to 0.1.62 accepts. */
const RELEASED = ['CN=Robert Casazza, O=Robert Casazza, C=US', 'Casazium'];

/** The names a build signed as `publisher` accepts; unsigned when it's empty. */
function publishers(publisher: string): string[] | undefined {
  for (const name of [
    'AZURE_TENANT_ID',
    'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET',
    'AZURE_SIGNING_ENDPOINT',
    'AZURE_SIGNING_ACCOUNT',
    'AZURE_SIGNING_PROFILE',
  ]) {
    vi.stubEnv(name, 'test');
  }
  vi.stubEnv('AZURE_SIGNING_PUBLISHER', publisher);
  const file = require.resolve('../electron-builder.cjs');
  delete require.cache[file];
  const config = require(file) as { publish: { publisherName?: string[] } };
  delete require.cache[file];
  return config.publish.publisherName;
}

/** Whether a build that accepts `names` installs an update whose certificate is `subject`. */
async function accepts(names: string[] | undefined, subject: string): Promise<boolean> {
  const file = path.resolve('update.exe');
  const execFile = childProcess.execFile;
  childProcess.execFile = (...args: unknown[]) => {
    const done = args.at(-1) as (error: null, stdout: string, stderr: string) => void;
    done(null, JSON.stringify({ Status: 0, Path: file, SignerCertificate: { Subject: subject } }), '');
  };
  try {
    const logger = { info: () => undefined, warn: () => undefined };
    return (await verifySignature(names ?? [], file, logger)) === null;
  } finally {
    childProcess.execFile = execFile;
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the identities Windows updates are accepted from', () => {
  it('lets released versions update to a build signed as Casazium', async () => {
    expect(await accepts(RELEASED, CASAZIUM)).toBe(true);
  });

  it.each(['Casazium', 'Robert Casazza'])(
    'accepts both identities in a build signed as %s',
    async (publisher) => {
      const names = publishers(publisher);
      expect(await accepts(names, CASAZIUM)).toBe(true);
      expect(await accepts(names, ROBERT_CASAZZA)).toBe(true);
    },
  );

  it.each([
    'CN=Casazium, O=Someone Else, L=Merrimack, S=New Hampshire, C=US',
    'CN=Casazium, O=Casazium, C=CA',
    'CN=Casazium LLC, O=Casazium LLC, C=US',
    'CN=Robert Casazza, O=Someone Else, C=US',
    'CN=Someone Else, O=Someone Else, C=US',
  ])('refuses an update signed as %s', async (subject) => {
    expect(await accepts(publishers('Casazium'), subject)).toBe(false);
  });

  it('names no publisher in an unsigned build', () => {
    expect(publishers('')).toBeUndefined();
  });
});
