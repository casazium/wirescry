import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import { generateCACertificate } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CALLBACK_MARKER,
  CERT_EDITS,
  CERT_MARKERS,
  CERT_TARGET,
  CONNECTION_MARKER,
  EDITS,
  IPV6_HOST_MARKER,
  IPV6_TLS_MARKER,
  LISTEN_EDITS,
  LISTEN_MARKER,
  LISTEN_MARKERS,
  LISTEN_TARGET,
  MARKER,
  MARKERS,
  PASSTHROUGH_EDITS,
  PASSTHROUGH_MARKERS,
  PASSTHROUGH_TARGET,
  patchMockttp,
  patchText,
  SERVER_EDITS,
  SERVER_MARKERS,
  SERVER_TARGET,
  SOCKET_EDITS,
  SOCKET_LOOP_MARKER,
  SOCKET_MARKERS,
  SOCKET_TARGET,
  TARGET,
  TRACK_MARKER,
  TUNNEL_CERT_MARKER,
  UPGRADE_HELPER,
  UPGRADE_MARKER,
  UTILS_EDITS,
  UTILS_MARKERS,
  UTILS_TARGET,
  URL_EDITS,
  URL_MARKERS,
  URL_TARGET,
  WS_EDITS,
  WS_LOOP_MARKER,
  WS_MARKERS,
  WS_TARGET,
} from '../scripts/patch-mockttp.mjs';
import { startBackend, type RunningBackend } from '../src/backend/backend';
import type { ExchangeDetail } from '../src/shared/api';
import { apiClient, exchangesIn, TOKEN, UI_ORIGIN } from './helpers';

// Wirescry patches Mockttp after install (scripts/patch-mockttp.mjs) so that an HTTP/2 response
// the server ended with its headers alone reaches the client the same way. gRPC sends most errors
// like that ("Trailers-Only"), and gRPC clients report INTERNAL instead of the real status otherwise.

describe('the Mockttp patch script', () => {
  const part = (name: string) => EDITS.find((edit) => edit.name === name)!;
  const pristine = EDITS.map((edit) => `before\n${edit.find}after\n`).join('');

  it('applies every part to text that has each place once', () => {
    const out = patchText(pristine);
    expect(out).toContain(MARKER);
    expect(out).toContain(CALLBACK_MARKER);
    expect(EDITS.map((edit) => edit.name)).toEqual([
      'helper',
      'detect',
      'callback-check',
      'callback',
      'connection-callback',
      'upgrade-helper',
      'upgrade-forward',
      'ipv6-no-h2-upstream',
    ]);
    for (const edit of EDITS) expect(out).toContain(edit.replace);
    expect(out).toContain('before\n');
  });

  it('leaves patched text alone, so running it twice is safe', () => {
    const once = patchText(pristine);
    expect(patchText(once)).toBe(once);
    // Each part once: the helper, for one, keeps the text it was found by.
    for (const edit of EDITS) expect(once.split(edit.replace).length - 1).toBe(1);
  });

  it('adds the newer parts to an install patched by an older version of the script', () => {
    const [helper, detect] = EDITS;
    const older = pristine.replace(helper!.find, helper!.replace).replace(detect!.find, detect!.replace);
    expect(older).toContain(MARKER);
    expect(older).not.toContain(CALLBACK_MARKER);
    const out = patchText(older);
    expect(out).toBe(patchText(pristine));
  });

  it('adds the per-connection parts to an install patched before them, in both files', () => {
    const isConnection = (edit: { tag: string }) => edit.tag.includes(CONNECTION_MARKER);
    for (const [target, edits] of [
      [TARGET, EDITS],
      [UTILS_TARGET, UTILS_EDITS],
    ] as const) {
      const pristineText = edits.map((edit) => `before\n${edit.find}after\n`).join('');
      const older = patchText(
        pristineText,
        edits.filter((edit) => !isConnection(edit)),
        target,
      );
      expect(older).not.toContain(CONNECTION_MARKER);
      expect(patchText(older, edits, target)).toBe(patchText(pristineText, edits, target));
    }
  });

  it("refuses an install patched by 0.1.31's script, rather than patch its callback part twice", async () => {
    // A computed path: the fixture has no type declarations, and needs none.
    const fixture = './fixtures/patch-mockttp-0.1.31.mjs';
    const previous = (await import(fixture)) as {
      EDITS: typeof EDITS;
      patchText: typeof patchText;
    };
    const pristineOld = previous.EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
    const older = previous.patchText(pristineOld);
    expect(older).toContain('wirescryCanEndWithHead');
    expect(() => patchText(older)).toThrow(/"callback" part of another version/);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-patch-'));
    try {
      const pristineUtils = UTILS_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
      const pristineServer = SERVER_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
      for (const [target, text] of [
        [TARGET, older],
        [SERVER_TARGET, pristineServer],
        [UTILS_TARGET, pristineUtils],
      ] as const) {
        mkdirSync(path.dirname(path.join(dir, target)), { recursive: true });
        writeFileSync(path.join(dir, target), text);
      }
      expect(() => patchMockttp(dir)).toThrow(/"callback" part of another version/);
      expect(readFileSync(path.join(dir, TARGET), 'utf8')).toBe(older);
      expect(readFileSync(path.join(dir, UTILS_TARGET), 'utf8')).toBe(pristineUtils);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the callback part no longer fits', () => {
    const missing = pristine.replace(part('callback').find, 'something else\n');
    expect(() => patchText(missing)).toThrow(/"callback" part of the patch matches 0 places/);
  });

  it('sends a callback reply as headers alone only over HTTP/2, with no body and no trailers', () => {
    const callback = part('callback').replace;
    expect(callback).toContain('(0, request_utils_1.isHttp2)(response)');
    expect(callback).toContain('!result.trailers');
    expect(callback).toContain('!(result.rawBody?.length > 0)');
    expect(callback).toMatch(
      /wirescryHeadAndEnd\(response, result\.statusCode \|\| 200, result\.headers\)\) \{\n\s*return;/,
    );
    // A bare end(): end("") would send the headers before the end.
    expect(part('callback-check').replace).toMatch(
      /response\.setHeader\(name, value\);\n\s*\}\n\s*response\.end\(\);\n\s*return true;/,
    );
    // Otherwise, exactly as Mockttp did.
    expect(callback.endsWith(part('callback').find)).toBe(true);
  });

  it('refuses when Mockttp has changed so a part no longer fits', () => {
    const missing = pristine.replace(EDITS[1]!.find, 'something else\n');
    expect(() => patchText(missing)).toThrow(/"detect" part of the patch matches 0 places/);
  });

  it('refuses to patch over a part from another version of the script, rather than add a second', () => {
    for (const edit of EDITS) {
      const tagged = patchText(pristine).replace(
        edit.replace,
        `${edit.tag} (an older wording)\n${edit.find}`,
      );
      expect(() => patchText(tagged)).toThrow(new RegExp(`"${edit.name}" part of another version`));
    }
  });

  it('gives every part a tag of its own, found in its text only', () => {
    for (const edit of EDITS) {
      expect(edit.replace).toContain(edit.tag);
      expect(edit.find).not.toContain(edit.tag);
      const others = EDITS.filter((other) => other !== edit);
      for (const other of others) expect(other.replace).not.toContain(edit.tag);
    }
  });

  it('refuses when a place appears twice, rather than guess', () => {
    const twice = pristine + EDITS[1]!.find;
    expect(() => patchText(twice)).toThrow(/"detect" part of the patch matches 2 places/);
  });

  it('patches the IP address parts in the server, certificate and passthrough files, once each', () => {
    for (const [target, edits] of [
      [SERVER_TARGET, SERVER_EDITS],
      [CERT_TARGET, CERT_EDITS],
      [PASSTHROUGH_TARGET, PASSTHROUGH_EDITS],
    ] as const) {
      const pristineText = edits.map((edit) => `before\n${edit.find}after\n`).join('');
      const once = patchText(pristineText, edits, target);
      for (const edit of edits) expect(once.split(edit.replace).length - 1).toBe(1);
      expect(patchText(once, edits, target)).toBe(once);
      for (const edit of edits) {
        expect(edit.replace).toContain(edit.tag);
        expect(edit.find).not.toContain(edit.tag);
        for (const other of edits) if (other !== edit) expect(other.replace).not.toContain(edit.tag);
      }
    }
    expect(SERVER_EDITS.map((edit) => edit.name)).toEqual([
      'upgrade-websocket-only',
      'tunnel-cert-pass',
      'tunnel-cert-param',
      'tunnel-cert-let',
      'tunnel-cert-host',
      'tunnel-cert-use',
    ]);
  });

  it('adds the tunnel certificate parts to a server file patched before them', () => {
    const pristineText = SERVER_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
    const older = patchText(
      pristineText,
      SERVER_EDITS.filter((edit) => !edit.tag.includes(TUNNEL_CERT_MARKER)),
      SERVER_TARGET,
    );
    expect(older).not.toContain(TUNNEL_CERT_MARKER);
    expect(patchText(older, SERVER_EDITS, SERVER_TARGET)).toBe(
      patchText(pristineText, SERVER_EDITS, SERVER_TARGET),
    );
  });

  it('refuses when the certificate or passthrough place has changed, rather than skip it', () => {
    expect(() => patchText('nothing here\n', CERT_EDITS, CERT_TARGET)).toThrow(
      /"ip-alt-name" part of the patch matches 0 places/,
    );
    expect(() => patchText('nothing here\n', PASSTHROUGH_EDITS, PASSTHROUGH_TARGET)).toThrow(
      /"ipv6-tls-host" part of the patch matches 0 places/,
    );
  });

  it("swaps the server's certificate only around the one synchronous call, and puts it back", () => {
    const use = SERVER_EDITS.find((edit) => edit.name === 'tunnel-cert-use')!.replace;
    expect(use).toMatch(
      /const shared = server\._sharedCreds;\n\s*server\._sharedCreds = wirescryContext;\n\s*try \{\n\s*tlsConnectionListener\.call\(server, socket\);\n\s*\}\n\s*finally \{\n\s*server\._sharedCreds = shared;/,
    );
    // Made before the swap, so nothing waits while it's in place.
    expect(use.indexOf('await wirescryContextFor')).toBeLessThan(
      use.indexOf('server._sharedCreds = wirescryContext'),
    );
    expect(use.slice(use.indexOf('server._sharedCreds = wirescryContext'))).not.toContain('await');
  });

  it('is checked again before packaging, by the same markers', () => {
    const require = createRequire(import.meta.url);
    const { MOCKTTP_PATCHED_FILES } = require('../scripts/check-mockttp-patched.cjs') as {
      MOCKTTP_PATCHED_FILES: Record<string, string[]>;
    };
    expect(MARKERS).toEqual([MARKER, CALLBACK_MARKER, UPGRADE_MARKER, CONNECTION_MARKER, IPV6_TLS_MARKER]);
    expect(SERVER_MARKERS).toEqual([UPGRADE_MARKER, TUNNEL_CERT_MARKER]);
    expect(UTILS_MARKERS).toEqual([TRACK_MARKER, CONNECTION_MARKER]);
    expect(LISTEN_MARKERS).toEqual([LISTEN_MARKER]);
    expect(CERT_MARKERS).toEqual([TUNNEL_CERT_MARKER]);
    expect(PASSTHROUGH_MARKERS).toEqual([IPV6_TLS_MARKER]);
    expect(URL_MARKERS).toEqual([IPV6_HOST_MARKER]);
    expect(SOCKET_MARKERS).toEqual([SOCKET_LOOP_MARKER]);
    expect(WS_MARKERS).toEqual([WS_LOOP_MARKER]);
    expect(MOCKTTP_PATCHED_FILES).toEqual({
      [TARGET]: MARKERS,
      [SERVER_TARGET]: SERVER_MARKERS,
      [UTILS_TARGET]: UTILS_MARKERS,
      [LISTEN_TARGET]: LISTEN_MARKERS,
      [CERT_TARGET]: CERT_MARKERS,
      [PASSTHROUGH_TARGET]: PASSTHROUGH_MARKERS,
      [URL_TARGET]: URL_MARKERS,
      [SOCKET_TARGET]: SOCKET_MARKERS,
      [WS_TARGET]: WS_MARKERS,
    });
    const builder = readFileSync(
      path.resolve(path.dirname(require.resolve('mockttp')), '../../../electron-builder.cjs'),
      'utf8',
    );
    expect(builder).toContain("checkMockttpPatched(path.join(__dirname, 'node_modules/mockttp'));");
    const config = require('../electron-builder.cjs') as { beforePack: (context: object) => void };
    // With the installed (patched) Mockttp, this check passes (later checks may fail: no build here).
    expect(() => config.beforePack({ electronPlatformName: 'darwin', arch: 3 })).not.toThrow(
      /Mockttp is not patched/,
    );
  });

  it('refuses to package when any file lacks any of its markers', async () => {
    const require = createRequire(import.meta.url);
    const { checkMockttpPatched } = require('../scripts/check-mockttp-patched.cjs') as {
      checkMockttpPatched: (packageDir: string) => void;
    };
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-check-'));
    const write = (target: string, markers: readonly string[]) => {
      mkdirSync(path.dirname(path.join(dir, target)), { recursive: true });
      writeFileSync(path.join(dir, target), markers.join('\n'));
    };
    try {
      write(TARGET, MARKERS);
      write(SERVER_TARGET, SERVER_MARKERS);
      write(UTILS_TARGET, UTILS_MARKERS);
      write(LISTEN_TARGET, LISTEN_MARKERS);
      write(CERT_TARGET, CERT_MARKERS);
      write(PASSTHROUGH_TARGET, PASSTHROUGH_MARKERS);
      write(URL_TARGET, URL_MARKERS);
      write(SOCKET_TARGET, SOCKET_MARKERS);
      write(WS_TARGET, WS_MARKERS);
      expect(() => checkMockttpPatched(dir)).not.toThrow();
      // The certificate and passthrough files, unpatched.
      for (const [target, markers] of [
        [CERT_TARGET, CERT_MARKERS],
        [PASSTHROUGH_TARGET, PASSTHROUGH_MARKERS],
        [URL_TARGET, URL_MARKERS],
        [SOCKET_TARGET, SOCKET_MARKERS],
        [WS_TARGET, WS_MARKERS],
      ] as const) {
        write(target, []);
        expect(() => checkMockttpPatched(dir)).toThrow(/Mockttp is not patched/);
        write(target, markers);
      }
      // The server file with its first part only, as before the tunnel certificate parts.
      write(SERVER_TARGET, [UPGRADE_MARKER]);
      expect(() => checkMockttpPatched(dir)).toThrow(/Mockttp is not patched/);
      write(SERVER_TARGET, SERVER_MARKERS);
      expect(() => checkMockttpPatched(dir)).not.toThrow();
      // The server file unpatched, as before this part of the patch.
      write(SERVER_TARGET, []);
      expect(() => checkMockttpPatched(dir)).toThrow(/Mockttp is not patched/);
      write(SERVER_TARGET, SERVER_MARKERS);
      // The same for the file where responses' headers are recorded.
      write(UTILS_TARGET, []);
      expect(() => checkMockttpPatched(dir)).toThrow(/Mockttp is not patched/);
      write(UTILS_TARGET, UTILS_MARKERS);
      // And the server file where Mockttp listens.
      write(LISTEN_TARGET, []);
      expect(() => checkMockttpPatched(dir)).toThrow(/Mockttp is not patched/);
      write(LISTEN_TARGET, LISTEN_MARKERS);
      // All of them, not any: an install patched by an older script has the first ones only.
      for (const missing of MARKERS) {
        write(
          TARGET,
          MARKERS.filter((marker) => marker !== missing),
        );
        expect(() => checkMockttpPatched(dir)).toThrow(/Mockttp is not patched/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fits Mockttp's real file: undoing it gives text the script patches to the same", () => {
    const require = createRequire(import.meta.url);
    const packageDir = path.dirname(path.dirname(require.resolve('mockttp')));
    for (const [target, edits] of [
      [TARGET, EDITS],
      [SERVER_TARGET, SERVER_EDITS],
      [UTILS_TARGET, UTILS_EDITS],
      [LISTEN_TARGET, LISTEN_EDITS],
    ] as const) {
      const installed = readFileSync(path.join(packageDir, target), 'utf8');
      let original = installed;
      for (const edit of [...edits].reverse()) original = original.replace(edit.replace, () => edit.find);
      expect(original).not.toContain('Wirescry patch');
      expect(patchText(original, edits, target)).toBe(installed);
    }
  });

  it('has been applied to the installed Mockttp', () => {
    const require = createRequire(import.meta.url);
    // Mockttp's main file is dist/main.js.
    const packageDir = path.dirname(path.dirname(require.resolve('mockttp')));
    const installed = readFileSync(path.join(packageDir, TARGET), 'utf8');
    for (const marker of MARKERS) expect(installed).toContain(marker);
    const server = readFileSync(path.join(packageDir, SERVER_TARGET), 'utf8');
    for (const marker of SERVER_MARKERS) expect(server).toContain(marker);
    const utils = readFileSync(path.join(packageDir, UTILS_TARGET), 'utf8');
    for (const marker of UTILS_MARKERS) expect(utils).toContain(marker);
    const listen = readFileSync(path.join(packageDir, LISTEN_TARGET), 'utf8');
    for (const marker of LISTEN_MARKERS) expect(listen).toContain(marker);
  });
});

describe('the Mockttp patch script, for the listening address', () => {
  const pristineListen = LISTEN_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');

  it('applies its part once, and leaves it alone after', () => {
    expect(LISTEN_EDITS.map((edit) => edit.name)).toEqual(['listen-host']);
    const once = patchText(pristineListen, LISTEN_EDITS, LISTEN_TARGET);
    expect(once).toContain('this.server.listen(port, this.wirescryListenHost);');
    expect(once).not.toContain('this.server.listen(port);');
    expect(patchText(once, LISTEN_EDITS, LISTEN_TARGET)).toBe(once);
  });

  it('is added to an install patched by the script before it, whose other files it leaves as they are', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-patch-'));
    try {
      const files = [
        [TARGET, patchText(EDITS.map((edit) => `before\n${edit.find}after\n`).join(''))],
        [
          SERVER_TARGET,
          patchText(
            SERVER_EDITS.map((e) => `before\n${e.find}after\n`).join(''),
            SERVER_EDITS,
            SERVER_TARGET,
          ),
        ],
        [
          UTILS_TARGET,
          patchText(UTILS_EDITS.map((e) => `before\n${e.find}after\n`).join(''), UTILS_EDITS, UTILS_TARGET),
        ],
        [
          CERT_TARGET,
          patchText(CERT_EDITS.map((e) => `before\n${e.find}after\n`).join(''), CERT_EDITS, CERT_TARGET),
        ],
        [
          PASSTHROUGH_TARGET,
          patchText(
            PASSTHROUGH_EDITS.map((e) => `before\n${e.find}after\n`).join(''),
            PASSTHROUGH_EDITS,
            PASSTHROUGH_TARGET,
          ),
        ],
        [
          URL_TARGET,
          patchText(URL_EDITS.map((e) => `before\n${e.find}after\n`).join(''), URL_EDITS, URL_TARGET),
        ],
        [
          SOCKET_TARGET,
          patchText(
            SOCKET_EDITS.map((e) => `before\n${e.find}after\n`).join(''),
            SOCKET_EDITS,
            SOCKET_TARGET,
          ),
        ],
        [WS_TARGET, patchText(WS_EDITS.map((e) => `before\n${e.find}after\n`).join(''), WS_EDITS, WS_TARGET)],
        [LISTEN_TARGET, pristineListen],
      ] as const;
      for (const [target, text] of files) {
        mkdirSync(path.dirname(path.join(dir, target)), { recursive: true });
        writeFileSync(path.join(dir, target), text);
      }
      expect(patchMockttp(dir)).toBe('patched');
      for (const [target, text] of files.slice(0, 8))
        expect(readFileSync(path.join(dir, target), 'utf8')).toBe(text);
      expect(readFileSync(path.join(dir, LISTEN_TARGET), 'utf8')).toBe(
        patchText(pristineListen, LISTEN_EDITS, LISTEN_TARGET),
      );
      expect(patchMockttp(dir)).toBe('already patched');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('adds the IP address parts to an install patched before them, leaving the other files as they are', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-patch-'));
    const pristineOf = (edits: ReadonlyArray<{ find: string }>) =>
      edits.map((e) => `before\n${e.find}after\n`).join('');
    try {
      const olderServer = patchText(
        pristineOf(SERVER_EDITS),
        SERVER_EDITS.filter((edit) => !edit.tag.includes(TUNNEL_CERT_MARKER)),
        SERVER_TARGET,
      );
      const isIp = (edit: { tag: string }) =>
        edit.tag.includes(TUNNEL_CERT_MARKER) ||
        edit.tag.includes(IPV6_TLS_MARKER) ||
        edit.tag.includes(IPV6_HOST_MARKER);
      const olderTarget = patchText(
        pristineOf(EDITS),
        EDITS.filter((edit) => !isIp(edit)),
      );
      expect(olderTarget).not.toContain(IPV6_TLS_MARKER);
      const files = [
        [UTILS_TARGET, patchText(pristineOf(UTILS_EDITS), UTILS_EDITS, UTILS_TARGET)],
        [LISTEN_TARGET, patchText(pristineListen, LISTEN_EDITS, LISTEN_TARGET)],
        [SERVER_TARGET, olderServer],
        [CERT_TARGET, pristineOf(CERT_EDITS)],
        [PASSTHROUGH_TARGET, pristineOf(PASSTHROUGH_EDITS)],
        [URL_TARGET, pristineOf(URL_EDITS)],
        [SOCKET_TARGET, patchText(pristineOf(SOCKET_EDITS), SOCKET_EDITS, SOCKET_TARGET)],
        [WS_TARGET, pristineOf(WS_EDITS)],
        [TARGET, olderTarget],
      ] as const;
      for (const [target, text] of files) {
        mkdirSync(path.dirname(path.join(dir, target)), { recursive: true });
        writeFileSync(path.join(dir, target), text);
      }
      expect(patchMockttp(dir)).toBe('patched');
      for (const [target, text] of files.slice(0, 2))
        expect(readFileSync(path.join(dir, target), 'utf8')).toBe(text);
      expect(readFileSync(path.join(dir, TARGET), 'utf8')).toBe(patchText(pristineOf(EDITS)));
      expect(readFileSync(path.join(dir, URL_TARGET), 'utf8')).toContain(IPV6_HOST_MARKER);
      expect(readFileSync(path.join(dir, SERVER_TARGET), 'utf8')).toBe(
        patchText(pristineOf(SERVER_EDITS), SERVER_EDITS, SERVER_TARGET),
      );
      expect(readFileSync(path.join(dir, CERT_TARGET), 'utf8')).toContain(TUNNEL_CERT_MARKER);
      expect(readFileSync(path.join(dir, PASSTHROUGH_TARGET), 'utf8')).toContain(IPV6_TLS_MARKER);
      // An install from before the WebSocket loop part gets it too.
      expect(readFileSync(path.join(dir, WS_TARGET), 'utf8')).toBe(
        patchText(pristineOf(WS_EDITS), WS_EDITS, WS_TARGET),
      );
      expect(patchMockttp(dir)).toBe('already patched');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses another version of its part, or a Mockttp that listens differently', () => {
    const [edit] = LISTEN_EDITS;
    expect(edit!.replace).toContain(edit!.tag);
    const tagged = `before\n${edit!.tag} (an older wording)\n${edit!.find}after\n`;
    expect(() => patchText(tagged, LISTEN_EDITS, LISTEN_TARGET)).toThrow(
      /mockttp-server\.js has the "listen-host" part of another version/,
    );
    expect(() => patchText('this.server.listen(port, host);\n', LISTEN_EDITS, LISTEN_TARGET)).toThrow(
      /mockttp-server\.js has changed: the "listen-host" part of the patch matches 0 places/,
    );
  });

  it('listens on all addresses, as Mockttp did, when Wirescry sets no address', async () => {
    const { getLocal } = await import('mockttp');
    const server = getLocal();
    await server.start(0);
    try {
      const address = ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo)
        .address;
      expect(['::', '0.0.0.0']).toContain(address);
    } finally {
      await server.stop();
    }
  });

  it('listens on the address Wirescry sets', async () => {
    const { getLocal } = await import('mockttp');
    const server = getLocal();
    (server as unknown as { wirescryListenHost: string }).wirescryListenHost = '127.0.0.1';
    await server.start(0);
    try {
      const address = ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo)
        .address;
      expect(address).toBe('127.0.0.1');
    } finally {
      await server.stop();
    }
  });
});

describe("the Mockttp patch script, for Mockttp's request utilities", () => {
  const pristineUtils = UTILS_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');

  it('applies its parts once, and leaves them alone after', () => {
    const once = patchText(pristineUtils, UTILS_EDITS, UTILS_TARGET);
    for (const edit of UTILS_EDITS) expect(once.split(edit.replace).length - 1).toBe(1);
    expect(patchText(once, UTILS_EDITS, UTILS_TARGET)).toBe(once);
  });

  it('adds :status last, so it comes first, and copies repeated values before reversing them', () => {
    const [later, copy, first] = UTILS_EDITS;
    expect(UTILS_EDITS.map((edit) => edit.name)).toEqual([
      'track-status-later',
      'track-copy',
      'track-status-first',
      'connection-helper',
      'connection-trailers',
      'connection-write-head',
    ]);
    expect(later!.replace).not.toContain("unshift([':status'");
    expect(copy!.replace).toContain('[...value].reverse()');
    expect(copy!.replace).not.toMatch(/(?<!\.\.\.)value\.reverse\(\)/);
    expect(first!.replace).toMatch(/unshift\(\[':status'[^\n]*\n\s*\}\n\s*return originalWriteHeader\.apply/);
  });

  it('gives every part a tag of its own, and refuses another version of one', () => {
    for (const edit of UTILS_EDITS) {
      expect(edit.replace).toContain(edit.tag);
      expect(edit.find).not.toContain(edit.tag);
      for (const other of UTILS_EDITS.filter((o) => o !== edit))
        expect(other.replace).not.toContain(edit.tag);
      const tagged = patchText(pristineUtils, UTILS_EDITS, UTILS_TARGET).replace(
        edit.replace,
        `${edit.tag} (an older wording)\n${edit.find}`,
      );
      expect(() => patchText(tagged, UTILS_EDITS, UTILS_TARGET)).toThrow(
        new RegExp(`request-utils\\.js has the "${edit.name}" part of another version`),
      );
    }
  });

  it("refuses when Mockttp's recording has changed, naming the file", () => {
    const missing = pristineUtils.replace(UTILS_EDITS[1]!.find, 'something else\n');
    expect(() => patchText(missing, UTILS_EDITS, UTILS_TARGET)).toThrow(
      /request-utils\.js has changed: the "track-copy" part of the patch matches 0 places/,
    );
  });

  it('changes no file when this one no longer fits', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-patch-'));
    try {
      const pristine = EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
      const pristineServer = SERVER_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
      for (const [target, text] of [
        [TARGET, pristine],
        [SERVER_TARGET, pristineServer],
        [UTILS_TARGET, 'a different Mockttp\n'],
      ] as const) {
        mkdirSync(path.dirname(path.join(dir, target)), { recursive: true });
        writeFileSync(path.join(dir, target), text);
      }
      expect(() => patchMockttp(dir)).toThrow(/track-status-later/);
      expect(readFileSync(path.join(dir, TARGET), 'utf8')).toBe(pristine);
      expect(readFileSync(path.join(dir, SERVER_TARGET), 'utf8')).toBe(pristineServer);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the Mockttp patch script, for upgrade offers', () => {
  const pristineServer = SERVER_EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
  const drop = new Function(`${UPGRADE_HELPER}\nreturn wirescryDropUpgradeOffer;`)() as (
    headers: [string, string][],
  ) => [string, string][];

  it('applies its server part once, and leaves it alone after', () => {
    const once = patchText(pristineServer, SERVER_EDITS, SERVER_TARGET);
    expect(once).toContain(UPGRADE_MARKER);
    expect(once).toContain('shouldUpgradeCallback');
    expect(patchText(once, SERVER_EDITS, SERVER_TARGET)).toBe(once);
  });

  it("refuses when Mockttp's server setup has changed, naming the file", () => {
    expect(() => patchText('nothing here\n', SERVER_EDITS, SERVER_TARGET)).toThrow(
      /http-combo-server\.js has changed: the "upgrade-websocket-only" part of the patch matches 0 places/,
    );
    const tagged = patchText(pristineServer, SERVER_EDITS, SERVER_TARGET).replace(
      SERVER_EDITS[0]!.replace,
      `${SERVER_EDITS[0]!.tag} (an older wording)\n${SERVER_EDITS[0]!.find}`,
    );
    expect(() => patchText(tagged, SERVER_EDITS, SERVER_TARGET)).toThrow(/part of another version/);
  });

  it('changes no file when the server file no longer fits', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-patch-'));
    try {
      const pristine = EDITS.map((edit) => `before\n${edit.find}after\n`).join('');
      for (const [target, text] of [
        [TARGET, pristine],
        [SERVER_TARGET, 'a different Mockttp\n'],
      ]) {
        mkdirSync(path.dirname(path.join(dir, target!)), { recursive: true });
        writeFileSync(path.join(dir, target!), text!);
      }
      expect(() => patchMockttp(dir)).toThrow(/upgrade-websocket-only/);
      expect(readFileSync(path.join(dir, TARGET), 'utf8')).toBe(pristine);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("takes out an h2c offer's headers, and only those, keeping the rest of Connection", () => {
    expect(
      drop([
        ['Host', 'example.com'],
        ['Connection', 'keep-alive, Upgrade, HTTP2-Settings'],
        ['Upgrade', 'h2c'],
        ['HTTP2-Settings', 'AAMAAABk'],
        ['X-Other', 'kept'],
      ]),
    ).toEqual([
      ['Host', 'example.com'],
      ['Connection', 'keep-alive'],
      ['X-Other', 'kept'],
    ]);
  });

  it('drops Connection when the offer was all it named, in any case', () => {
    expect(
      drop([
        ['connection', 'UPGRADE'],
        ['upgrade', 'TLS/1.2'],
      ]),
    ).toEqual([]);
  });

  it('reads every Connection header, as one list', () => {
    expect(
      drop([
        ['Connection', 'keep-alive'],
        ['Connection', 'upgrade'],
        ['Upgrade', 'h2c'],
      ]),
    ).toEqual([['Connection', 'keep-alive']]);
  });

  it("keeps HTTP2-Settings that Connection doesn't name", () => {
    expect(
      drop([
        ['Connection', 'Upgrade'],
        ['Upgrade', 'TLS/1.2'],
        ['HTTP2-Settings', 'x'],
      ]),
    ).toEqual([['HTTP2-Settings', 'x']]);
  });

  it('takes the offer out of Connection: close, Upgrade, and names in any case', () => {
    expect(
      drop([
        ['Connection', 'close, Upgrade, http2-settings'],
        ['upgrade', 'h2c'],
        ['http2-settings', 'x'],
        ['Content-Length', 5 as unknown as string],
      ]),
    ).toEqual([
      ['Connection', 'close'],
      ['Content-Length', 5],
    ]);
  });

  it('takes "upgrade" out of Connection even with no Upgrade header', () => {
    expect(drop([['Connection', 'keep-alive, upgrade']])).toEqual([['Connection', 'keep-alive']]);
  });

  it('leaves a request with no offer exactly as it was', () => {
    const headers: [string, string][] = [
      ['Connection', 'keep-alive'],
      ['Upgrade', 'TLS/1.2'],
    ];
    expect(drop(headers)).toBe(headers);
    expect(drop([])).toEqual([]);
  });
});

/** Opens a CONNECT tunnel through the proxy. */
function tunnel(proxyPort: number, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.once('connect', (res, socket) => {
      if (res.statusCode === 200) resolve(socket);
      else reject(new Error(`CONNECT failed: ${res.statusCode}`));
    });
    req.once('error', reject);
    req.end();
  });
}

interface H2Result {
  headers: http2.IncomingHttpHeaders;
  /** Whether the response headers were marked as the end of the stream. */
  headersEnded: boolean;
  body: string;
  trailers?: http2.IncomingHttpHeaders;
  rstCode?: number;
}

describe('HTTP/2 responses that end with their headers, through Wirescry', () => {
  let dataDir: string;
  let backend: RunningBackend;
  let upstream: http2.Http2SecureServer;
  let upstreamPort: number;
  let ca: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-h2-headers-only-'));
    const upstreamCA = await generateCACertificate();
    const require = createRequire(import.meta.url);
    const { getCA } = require('mockttp/dist/util/certificates');
    const leaf = await (
      await getCA({ key: upstreamCA.key, cert: upstreamCA.cert })
    ).generateCertificate('localhost');

    upstream = http2.createSecureServer({ key: leaf.key, cert: leaf.cert });
    upstream.on('stream', (stream, headers) => {
      const route = headers[':path']?.split('?')[0];
      const grpc = { 'content-type': 'application/grpc' };
      if (route === '/trailers-only') {
        // A gRPC error with no messages: one block of headers, marked as the end.
        stream.respond(
          { ':status': 200, ...grpc, 'grpc-status': '5', 'grpc-message': 'order%2042%20not%20found' },
          { endStream: true },
        );
      } else if (route === '/trailers-only-cookies') {
        // Headers alone, with a header that appears twice: order matters for cookies.
        stream.respond(
          { ':status': 200, ...grpc, 'grpc-status': '16', 'set-cookie': ['a=1', 'b=2'] },
          { endStream: true },
        );
      } else if (route === '/ok') {
        // A normal gRPC reply: headers, one empty message, then the status in trailers.
        stream.respond({ ':status': 200, ...grpc }, { waitForTrailers: true });
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end(Buffer.from([0, 0, 0, 0, 0]));
      } else if (route === '/quick-body') {
        // Headers and a short body, ended at once: the body must not be lost.
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        stream.end('all of it');
      } else if (route === '/late-end') {
        // Headers now, the (empty) end later: the headers mustn't wait for the end.
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        setTimeout(() => stream.end(), 400);
      } else {
        stream.respond({ ':status': 404 }, { endStream: true });
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;

    backend = await startBackend({
      dataDir,
      token: TOKEN,
      allowedOrigins: [UI_ORIGIN],
      upstreamCAs: [upstreamCA.cert],
    });
    ca = await readFile(backend.caCertPath, 'utf8');
  });

  afterAll(async () => {
    await backend?.stop();
    // Wirescry keeps its HTTP/2 connection to the server open, so don't wait for it to close.
    upstream?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Sends one HTTP/2 request through Wirescry, noting how the response arrived. */
  const viaWirescry = async (urlPath: string, onHeaders?: () => void): Promise<H2Result> => {
    const socket = await tunnel(backend.proxyPort, `localhost:${upstreamPort}`);
    const secure = tls.connect({ socket, servername: 'localhost', ca, ALPNProtocols: ['h2'] });
    const session = http2.connect(`https://localhost:${upstreamPort}`, { createConnection: () => secure });
    try {
      return await new Promise<H2Result>((resolve, reject) => {
        const req = session.request(
          { ':method': 'POST', ':path': urlPath, 'content-type': 'application/grpc', te: 'trailers' },
          { endStream: true },
        );
        const result: H2Result = { headers: {}, headersEnded: false, body: '' };
        req.on('response', (headers, flags) => {
          result.headers = headers;
          result.headersEnded = (flags & http2.constants.NGHTTP2_FLAG_END_STREAM) !== 0;
          onHeaders?.();
        });
        req.on('trailers', (trailers) => (result.trailers = trailers));
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => (result.body += chunk));
        req.on('error', reject);
        req.on('close', () => resolve({ ...result, rstCode: req.rstCode }));
      });
    } finally {
      session.close();
    }
  };

  it('passes on a gRPC error sent as headers alone, still marked as the end', async () => {
    const result = await viaWirescry('/trailers-only');
    expect(result.headersEnded).toBe(true);
    expect(result.headers[':status']).toBe(200);
    expect(result.headers['grpc-status']).toBe('5');
    expect(result.headers['grpc-message']).toBe('order%2042%20not%20found');
    expect(result.body).toBe('');
    expect(result.trailers).toBeUndefined();
    expect(result.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
  });

  it('still records the status and headers of such a response', async () => {
    const api = await apiClient(backend.apiPort);
    await viaWirescry('/trailers-only?recorded');
    let id: string | undefined;
    await expect
      .poll(() => {
        id = exchangesIn(api.messages).find((e) => e.path === '/trailers-only?recorded' && e.status)?.id;
        return id;
      })
      .toBeTruthy();
    const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: id! });
    expect(detail.summary.status).toBe(200);
    const names = (detail.responseHeaders ?? []).map(([name]) => name.toLowerCase());
    expect(names).toContain('grpc-status');
    expect(names).toContain('grpc-message');
    api.close();
  });

  it('keeps repeated headers in order, sent and recorded', async () => {
    const api = await apiClient(backend.apiPort);
    const result = await viaWirescry('/trailers-only-cookies');
    expect(result.headersEnded).toBe(true);
    expect(result.headers['grpc-status']).toBe('16');
    expect(result.headers['set-cookie']).toEqual(['a=1', 'b=2']);
    let id: string | undefined;
    await expect
      .poll(() => {
        id = exchangesIn(api.messages).find((e) => e.path === '/trailers-only-cookies' && e.status)?.id;
        return id;
      })
      .toBeTruthy();
    const detail = await api.send<ExchangeDetail>({ command: 'getExchange', exchangeId: id! });
    const cookies = (detail.responseHeaders ?? []).filter(([name]) => name.toLowerCase() === 'set-cookie');
    expect(cookies.map(([, value]) => value)).toEqual(['a=1', 'b=2']);
    api.close();
  });

  it('leaves a normal gRPC reply as it was: headers, message, then status in trailers', async () => {
    const result = await viaWirescry('/ok');
    expect(result.headersEnded).toBe(false);
    expect(result.headers['grpc-status']).toBeUndefined();
    expect(result.body.length).toBe(5);
    expect(result.trailers?.['grpc-status']).toBe('0');
  });

  it("doesn't lose a short body that arrived with the end", async () => {
    const result = await viaWirescry('/quick-body');
    expect(result.headersEnded).toBe(false);
    expect(result.body).toBe('all of it');
  });

  it("doesn't hold back headers until a slow response ends", async () => {
    let headersAt = 0;
    const result = await viaWirescry('/late-end', () => (headersAt = Date.now()));
    const endedAt = Date.now();
    expect(result.headersEnded).toBe(false);
    expect(result.body).toBe('');
    // The server ends 400 ms after its headers; the headers must have come well before that.
    expect(endedAt - headersAt).toBeGreaterThan(200);
  });

  it('passes on any response ended with its headers the same way, such as a 404', async () => {
    const result = await viaWirescry('/nothing-here');
    expect(result.headersEnded).toBe(true);
    expect(result.headers[':status']).toBe(404);
    expect(result.body).toBe('');
  });
});
