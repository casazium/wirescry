/**
 * Wirescry's certificate in a real emulator's system store, through the real ADB server. Skipped
 * unless WIRESCRY_ANDROID_DEVICE names a connected emulator that allows root (a Google APIs or
 * AOSP image), e.g.:
 *
 *   WIRESCRY_ANDROID_DEVICE=emulator-5554 npx vitest run test/android-system-store-device.test.ts
 *
 * It adds a test certificate and takes it out again; a reboot also clears it.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateCACertificate, getLocal } from 'mockttp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adbEndpoint, adbShell } from '../src/backend/android/adb-client';
import { findAdb } from '../src/backend/android/adb-server';
import { subjectHashOld } from '../src/backend/android/subject-hash';
import { FOLDER, SystemStore } from '../src/backend/android/system-store';
import { startUpstreamOnPickedPort } from './helpers';

const SERIAL = process.env.WIRESCRY_ANDROID_DEVICE;

describe.skipIf(!SERIAL)('The system store on a real emulator', () => {
  const run = promisify(execFile);
  const adbPath = findAdb() ?? 'adb';
  const adb = async (...args: string[]): Promise<string> =>
    (await run(adbPath, ['-s', SERIAL!, ...args], { timeout: 60_000 })).stdout.replace(/\r/g, '').trim();
  /** Runs a command as root, its script on stdin (as Wirescry does). */
  const root = async (script: string): Promise<string> =>
    (await adbShell(adbEndpoint(), SERIAL!, 'su 0 sh', { input: Buffer.from(script) })).stdout
      .replace(/\r/g, '')
      .trim();
  const store = new SystemStore({
    io: { shell: (serial, command, input) => adbShell(adbEndpoint(), serial, command, { input }) },
  });
  let storePath: string;
  let first: string;
  let second: string;
  /** The store's SELinux label: system_security_cacerts_file from Android 10 or so, system_file before. */
  let label: string;
  /** Runs a command in zygote's mount namespace: with nsenter, or in init's where there's none (Android 9). */
  const inZygote = async (z: string, command: string): Promise<string> =>
    root(
      `if command -v nsenter >/dev/null; then nsenter --mount=/proc/${z}/ns/mnt -- ${command}; else ${command}; fi\n`,
    );
  /** Another tool's own store over the store, in zygote's namespace, as a Magisk module might. */
  const mountOther = async (z: string): Promise<void> => {
    await root(
      `mkdir -p /data/local/tmp/other-cacerts && cp ${storePath}/* /data/local/tmp/other-cacerts/ && touch /data/local/tmp/other-cacerts/other-marker && chcon -R ${label} /data/local/tmp/other-cacerts\n`,
    );
    await inZygote(z, `mount --bind /data/local/tmp/other-cacerts ${storePath}`);
  };
  /** Takes the other tool's store away again, every copy of it. */
  const unmountOther = async (z: string): Promise<void> => {
    for (let i = 0; i < 4; i++) {
      if ((await root(`grep -c other-cacerts /proc/${z}/mountinfo || true\n`)) === '0') return;
      await inZygote(z, `umount ${storePath}`);
    }
  };

  /** Whether a process's own view of the store has this file (/proc/<pid>/root is its namespace's /). */
  const seenBy = async (pid: string, file: string): Promise<boolean> =>
    (await root(`[ -f /proc/${pid}/root${storePath}/${file} ] && echo yes || echo no\n`)) === 'yes';
  const zygote = async (): Promise<string> => (await adb('shell', 'pidof zygote64 zygote')).split(' ')[0]!;
  /** Starts Settings afresh and returns its pid: an app forked from zygote after the change. */
  const freshApp = async (): Promise<string> => {
    await adb('shell', 'am force-stop com.android.settings');
    await adb('shell', 'am start -W -a android.settings.SETTINGS');
    for (let i = 0; i < 50; i++) {
      const pid = await adb('shell', 'pidof com.android.settings').catch(() => '');
      if (pid) return pid.split(' ')[0]!;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('Settings didn’t start');
  };

  beforeAll(async () => {
    expect(await store.available(SERIAL!)).toBe(true);
    // Android 14+ reads the Conscrypt module's store (system-store.ts).
    storePath =
      (await root('[ -d /apex/com.android.conscrypt/cacerts ] && echo yes || echo no\n')) === 'yes'
        ? '/apex/com.android.conscrypt/cacerts'
        : '/system/etc/security/cacerts';
    label = (await root(`ls -dZ ${storePath}\n`)).split(' ')[0]!;
    expect(label).toMatch(/^u:object_r:(system_security_cacerts_file|system_file):s0$/);
    first = (await generateCACertificate({ subject: { commonName: 'Wirescry test A' } })).cert;
    second = (await generateCACertificate({ subject: { commonName: 'Wirescry test B' } })).cert;
    await store.remove(SERIAL!);
  }, 120_000);

  afterAll(async () => {
    if (SERIAL) await store.remove(SERIAL).catch(() => undefined);
  }, 60_000);

  it(
    'adds it where zygote and new and running apps see it, and takes it out again',
    { timeout: 120_000 },
    async () => {
      const file = `${subjectHashOld(first)}.0`;
      // Counted before: on API 33 a mount in zygote's namespace shows in init's too.
      const original = Number(await root(`ls ${storePath} | wc -l\n`));
      const running = await freshApp();
      expect(await store.state(SERIAL!, first)).toBe('off');
      expect(await seenBy(running, file)).toBe(false);

      await store.add(SERIAL!, first);
      expect(await store.state(SERIAL!, first)).toBe('on');
      expect(await seenBy(await zygote(), file)).toBe(true);
      expect(await seenBy(running, file)).toBe(true);
      const fresh = await freshApp();
      expect(await seenBy(fresh, file)).toBe(true);
      // The store's own certificates are all still there, with the right owner, mode and label.
      expect(Number(await root(`ls /proc/${fresh}/root${storePath} | wc -l\n`))).toBe(original + 1);
      expect(await root(`ls -lZ /proc/${fresh}/root${storePath}/${file}\n`)).toMatch(
        new RegExp(`^-rw-r--r-- \\d+ root root ${label} `),
      );

      await store.remove(SERIAL!);
      expect(await store.state(SERIAL!, first)).toBe('off');
      expect(await seenBy(await zygote(), file)).toBe(false);
      expect(await seenBy(await freshApp(), file)).toBe(false);
    },
  );

  it(
    'adds it once however often it’s asked, and replaces an older certificate of Wirescry’s',
    { timeout: 120_000 },
    async () => {
      await store.add(SERIAL!, first);
      await store.add(SERIAL!, first);
      const mounts = await root(`grep -c "wirescry-cacerts" /proc/${await zygote()}/mountinfo\n`);
      expect(mounts).toBe('1');
      expect(await store.state(SERIAL!, second)).toBe('old');

      await store.add(SERIAL!, second);
      expect(await store.state(SERIAL!, second)).toBe('on');
      const app = await freshApp();
      expect(await seenBy(app, `${subjectHashOld(second)}.0`)).toBe(true);
      expect(await seenBy(app, `${subjectHashOld(first)}.0`)).toBe(false);
      expect(await root(`grep -c "wirescry-cacerts" /proc/${await zygote()}/mountinfo\n`)).toBe('1');
      await store.remove(SERIAL!);
    },
  );

  it(
    'never deletes its folder, so a store mounted from it is never left empty',
    { timeout: 60_000 },
    async () => {
      const original = Number(await root(`ls ${storePath} | wc -l\n`));
      await store.add(SERIAL!, first);
      const inode = await root(`stat -c %i ${FOLDER}\n`);
      await store.add(SERIAL!, second);
      expect(await root(`stat -c %i ${FOLDER}\n`)).toBe(inode);
      expect(Number(await root(`ls /proc/${await freshApp()}/root${storePath} | wc -l\n`))).toBe(
        original + 1,
      );
      await store.remove(SERIAL!);
    },
  );

  it('leaves another tool’s mount over the store alone', { timeout: 60_000 }, async () => {
    // Another folder mounted over the store in zygote's namespace, as a Magisk module might.
    const z = await zygote();
    await mountOther(z);
    try {
      await store.remove(SERIAL!);
      expect(await root(`grep -c "other-cacerts" /proc/${z}/mountinfo\n`)).toBe('1');
    } finally {
      await unmountOther(z);
    }
  });
  it(
    'still reads the store when its record names nothing (an add that stopped partway)',
    { timeout: 60_000 },
    async () => {
      for (const junk of ['', 'not-a-name', '../../../../system/etc/hosts', '0322822d.0']) {
        await root(`echo '${junk}' > ${FOLDER}.owned\n`);
        expect(await store.state(SERIAL!, first)).toBe('off');
      }
      await store.add(SERIAL!, first);
      await root(`echo 'not-a-name' > ${FOLDER}.owned\n`);
      // Mounted, but which certificate is Wirescry's isn't known: not this one.
      expect(await store.state(SERIAL!, first)).toBe('old');
      await store.add(SERIAL!, first);
      expect(await store.state(SERIAL!, first)).toBe('on');
      await store.remove(SERIAL!);
    },
  );

  it(
    'leaves another tool’s mount on top of Wirescry’s, and says so where Wirescry’s must stay too',
    { timeout: 60_000 },
    async () => {
      await store.add(SERIAL!, first);
      const z = await zygote();
      await mountOther(z);
      try {
        // On 36 and 37 Wirescry's stays under it, and Remove says why. On 33 zygote follows init's
        // namespace, so Wirescry's goes from under it there, and the other stays on its own.
        const removed = await store.remove(SERIAL!).then(
          () => true,
          (error: Error) => {
            expect(error.message).toMatch(/another tool has mounted its own store over Wirescry/);
            return false;
          },
        );
        // Counted, not exact: on Android 9 a mount stacked on a propagated one shows twice.
        const count = async (name: string) =>
          Number(await root(`grep -c "${name}" /proc/${z}/mountinfo || true\n`));
        expect(await count('other-cacerts')).toBeGreaterThan(0);
        if (removed) expect(await count('wirescry-cacerts')).toBe(0);
        else expect(await count('wirescry-cacerts')).toBeGreaterThan(0);
        // The other tool's store is what zygote, and so new apps, see.
        expect(await root(`ls /proc/${z}/root${storePath}/other-marker\n`)).toMatch(/other-marker$/);
      } finally {
        await unmountOther(z);
      }
      await store.remove(SERIAL!);
      expect(await store.state(SERIAL!, first)).toBe('off');
    },
  );

  /** The links to Wirescry's certificate among the user's own (`ls -Z` lines, links only). */
  const links = async (): Promise<string[]> =>
    (await root('ls -lZ /data/misc/user/0/cacerts-added 2>/dev/null || true\n'))
      .split('\n')
      .filter((l) => l.startsWith('l'));

  it(
    'links it into the user’s certificates, one link however often it’s added, and takes the link away',
    { timeout: 120_000 },
    async () => {
      // A certificate of the user's own stays.
      const own = '/data/misc/user/0/cacerts-added/00000000.0';
      expect(await links()).toEqual([]);
      await store.add(SERIAL!, first);
      await store.add(SERIAL!, first);
      await store.add(SERIAL!, second);
      const hash = subjectHashOld(second);
      const [link, ...more] = await links();
      expect(more).toEqual([]);
      expect(link).toContain('u:object_r:system_file:s0');
      expect(link).toMatch(new RegExp(` ${hash}\\.77 -> ${storePath}/${hash}\\.0$`));
      await root(`echo mine > ${own}\n`);
      try {
        await store.remove(SERIAL!);
        expect(await links()).toEqual([]);
        expect(await root(`cat ${own}\n`)).toBe('mine');
      } finally {
        await root(`rm -f ${own}\n`);
      }
    },
  );

  it(
    'makes Chrome trust it, open or started afresh, until it’s taken out',
    { timeout: 180_000 },
    async (context) => {
      const chrome = 'com.android.chrome';
      if (!(await adb('shell', `pm list packages ${chrome}`)).includes(chrome)) return context.skip();
      const authority = await generateCACertificate({ subject: { commonName: 'Wirescry test Chrome' } });
      const server = getLocal({ https: authority });
      await startUpstreamOnPickedPort(server);
      await server.forAnyRequest().thenReply(200, 'hello');
      const seen: string[] = [];
      let refusals = 0;
      await server.on('request', (r) => void seen.push(r.path));
      await server.on('tls-client-error', () => void (refusals += 1));
      const port = `tcp:${server.port}`;
      const flags = '/data/local/tmp/chrome-command-line';
      let visit = 0;
      /** Opens a page in Chrome: whether it trusted the certificate (the page was asked for) or refused it. */
      const trusts = async (restart: boolean): Promise<boolean> => {
        if (restart) await adb('shell', `am force-stop ${chrome}`);
        const page = `/visit-${++visit}`;
        const before = refusals;
        await adb(
          'shell',
          `am start -a android.intent.action.VIEW -d https://localhost:${server.port}${page} -p ${chrome}`,
        );
        // Chrome tries a refused page again, so a refusal just after opening may be the last page's:
        // it counts only once this page has had time to load.
        const opened = Date.now();
        await expect
          .poll(() => seen.includes(page) || (refusals > before && Date.now() - opened > 8000), {
            timeout: 45_000,
          })
          .toBe(true);
        return seen.includes(page);
      };
      // Skips Chrome's welcome screens. It reads the file on a debuggable Android, or as the app to debug.
      const hadFlags = (await root(`[ -e ${flags} ] && echo yes || echo no\n`)) === 'yes';
      try {
        await adb('reverse', port, port);
        if (!hadFlags)
          await root(
            `echo '_ --disable-fre --no-first-run --no-default-browser-check' > ${flags}; chmod 644 ${flags}\n`,
          );
        await adb('shell', `am set-debug-app --persistent ${chrome}`);
        expect(await trusts(true)).toBe(false);
        await store.add(SERIAL!, authority.cert);
        expect(await trusts(false)).toBe(true);
        expect(await trusts(true)).toBe(true);
        await store.remove(SERIAL!);
        expect(await trusts(true)).toBe(false);
      } finally {
        await adb('shell', `am force-stop ${chrome}`).catch(() => undefined);
        await adb('shell', 'am clear-debug-app').catch(() => undefined);
        if (!hadFlags) await root(`rm -f ${flags}\n`).catch(() => undefined);
        await adb('reverse', '--remove', port).catch(() => undefined);
        await server.stop();
      }
    },
  );
});
