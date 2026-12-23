/**
 * Wirescry's certificate in an emulator's system store: the scripts' answers read back, what's
 * refused, and how Android setup offers it, keeps it after a restart or a certificate reset, and
 * takes it out. Against the fake ADB server, whose `su 0 sh` keeps a system store as the Google
 * APIs emulators were measured to (system-store.ts). The scripts themselves run on real emulators
 * in android-system-store-device.test.ts.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { generateCACertificate, generateSPKIFingerprint } from 'mockttp';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ShellResult } from '../src/backend/android/adb-client';
import { AndroidSetup } from '../src/backend/android/setup';
import { subjectHashOld } from '../src/backend/android/subject-hash';
import { FOLDER, scripts, SystemStore, type SystemStoreIo } from '../src/backend/android/system-store';
import type { DeviceListeners } from '../src/backend/device-listeners';
import type { AndroidDevice, ExchangeSource } from '../src/shared/api';
import { fakeDeviceState, fakeSystemStore, startDeviceServer, type FakeDeviceState } from './fake-adb';

let ca: { key: string; cert: string; spki: string };
let other: { cert: string; spki: string };
beforeAll(async () => {
  const one = await generateCACertificate({ subject: { commonName: 'Wirescry CA (test0001)' } });
  const two = await generateCACertificate({ subject: { commonName: 'Wirescry CA (test0002)' } });
  ca = { ...one, spki: await generateSPKIFingerprint(one.cert) };
  other = { cert: two.cert, spki: await generateSPKIFingerprint(two.cert) };
});

const answer = (stdout: string, exitCode = 0, stderr = ''): ShellResult => ({ stdout, stderr, exitCode });
/** A device that answers every command with `result`, keeping what it was sent. */
function oneAnswer(result: ShellResult) {
  const sent: Array<{ command: string; input: string }> = [];
  const io: SystemStoreIo = {
    shell: async (_serial, command, input) => {
      sent.push({ command, input: input?.toString('utf8') ?? '' });
      return result;
    },
  };
  return { store: new SystemStore({ io }), sent };
}

const run = promisify(execFile);

describe('SystemStore', () => {
  it('can change the store only when su makes the shell user root', async () => {
    expect(await oneAnswer(answer('0\n')).store.available('e')).toBe(true);
    expect(await oneAnswer(answer('0\r\n')).store.available('e')).toBe(true);
    // No su (Google Play images), su refusing, or su not making it root.
    expect(await oneAnswer(answer('', 127, 'su: not found')).store.available('e')).toBe(false);
    expect(await oneAnswer(answer('0\n', 1)).store.available('e')).toBe(false);
    expect(await oneAnswer(answer('2000\n')).store.available('e')).toBe(false);
    const { store, sent } = oneAnswer(answer('0\n'));
    await store.available('e');
    expect(sent).toEqual([{ command: 'su 0 sh', input: 'id -u\n' }]);
  });

  it('reads whether the store has this certificate, an older one of Wirescry’s, or none', async () => {
    const state = (stdout: string) => oneAnswer(answer(stdout)).store.state('e', ca.cert);
    expect(await state('mounted no\n')).toBe('off');
    // The folder may still hold a certificate after a restart, but nothing shows it.
    expect(await state(`mounted no\ncertificate\n${ca.cert}`)).toBe('off');
    expect(await state(`mounted yes\ncertificate\n${ca.cert}`)).toBe('on');
    expect(await state(`mounted yes\r\ncertificate\r\n${ca.cert.replace(/\n/g, '\r\n')}`)).toBe('on');
    expect(await state(`mounted yes\ncertificate\n${other.cert}`)).toBe('old');
    // Mounted, but its record of what it added is gone: not this certificate.
    expect(await state('mounted yes\n')).toBe('old');
  });

  it('says why it can’t read the store', async () => {
    await expect(oneAnswer(answer('error: no zygote\n')).store.state('e', ca.cert)).rejects.toThrow(
      'Couldn’t read the system store: no zygote',
    );
    // An error after an answer still counts: the script stopped partway.
    await expect(
      oneAnswer(answer(`mounted yes\ncertificate\n${ca.cert}\nerror: no zygote\n`)).store.state('e', ca.cert),
    ).rejects.toThrow('Couldn’t read the system store: no zygote');
    await expect(oneAnswer(answer('', 1, 'boom')).store.state('e', ca.cert)).rejects.toThrow(/boom/);
    await expect(oneAnswer(answer('something else\n')).store.state('e', ca.cert)).rejects.toThrow(
      /Couldn’t read/,
    );
  });

  it('adds the certificate under its subject hash, in a script to su on stdin', async () => {
    const { store, sent } = oneAnswer(answer('done mounted=64 already=0 failed=0\n'));
    await store.add('e', ca.cert.replace(/\n/g, '\r\n'));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.command).toBe('su 0 sh');
    const script = sent[0]!.input;
    const hash = subjectHashOld(ca.cert);
    expect(script).toContain(
      `cat > ${FOLDER}/.wirescry-new <<'WIRESCRY_CERTIFICATE_END'\n${ca.cert.trimEnd()}\nWIRESCRY_CERTIFICATE_END\n`,
    );
    // Moved into place whole, under its subject hash.
    expect(script).toContain(`mv ${FOLDER}/.wirescry-new ${FOLDER}/${hash}.$n`);
    expect(script).not.toContain('\r');
    expect(script).toContain(`echo ${hash}.$n > ${FOLDER}.owned`);
  });

  it('never deletes its folder or anything outside it', () => {
    for (const script of [scripts.add(ca.cert, subjectHashOld(ca.cert)), scripts.remove, scripts.state]) {
      expect(script).not.toMatch(/rm -[a-z]*r/);
      expect(script).not.toMatch(/rmdir/);
      // Every removal names a file inside the folder, or a link Wirescry made (unlink_users, below).
      for (const rm of script.match(/rm -f \S+/g) ?? [])
        expect(rm).toMatch(/^rm -f ("\/data\/local\/tmp\/wirescry-cacerts\/\$\{f|"\$l";;$)/);
    }
  });

  it('adds nothing but a lone certificate, and runs nothing for anything else', async () => {
    const { store, sent } = oneAnswer(answer('done mounted=1 already=0 failed=0\n'));
    for (const pem of [ca.key, `${ca.cert}${ca.key}`, `${ca.cert}${other.cert}`, '', 'hello']) {
      await expect(store.add('e', pem)).rejects.toThrow(/isn’t a certificate Wirescry would add/);
    }
    expect(sent).toEqual([]);
  });

  it('says why adding or removing failed', async () => {
    const fails = (result: ShellResult) => oneAnswer(result).store;
    await expect(fails(answer('copying\nerror: can’t copy the store\n')).add('e', ca.cert)).rejects.toThrow(
      'Couldn’t add the certificate to the system store: can’t copy the store.',
    );
    await expect(fails(answer('', 1, 'su: denied\n')).add('e', ca.cert)).rejects.toThrow(/su: denied/);
    // No report at all: not done.
    await expect(fails(answer('')).add('e', ca.cert)).rejects.toThrow(/exit code 0/);
    await expect(fails(answer('error: zygote still shows it\n')).remove('e')).rejects.toThrow(
      'Couldn’t remove the certificate from the system store: zygote still shows it.',
    );
    await expect(fails(answer('done unmounted=0 failed=0\n')).remove('e')).resolves.toBeUndefined();
  });
});

/** Listeners that hand out ports without proxying anything. */
function fakeListeners(): DeviceListeners {
  const opened = new Map<string, { source: ExchangeSource; port: number }>();
  let next = 9001;
  return {
    async open(source, port) {
      if (!opened.has(source.id)) opened.set(source.id, { source, port: port ?? next++ });
      return { port: opened.get(source.id)!.port };
    },
    async close(id) {
      opened.delete(id);
    },
    list: () => [...opened.values()].map((l) => ({ ...l, localAccess: false })),
    setLocalAccess() {},
    onPortChange: () => () => undefined,
  };
}

describe('Which mount is on top at the store (the script’s top(), run by this computer’s sh)', () => {
  const C = '/system/etc/security/cacerts';
  const line = (id: number, parent: number, root: string, at = C) =>
    `${id} ${parent} 252:0 ${root} ${at} rw,relatime master:1 - ext4 /dev/block/dm-0 rw`;
  const base = line(10, 1, '/', '/');
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-top-'));
  });
  afterEach(async () => {
    await rm(path.join(dir, 'mountinfo'), { force: true });
  });
  /** Runs top() on a namespace whose mount table has these lines (or none at all). */
  const top = async (lines: string[] | undefined): Promise<string> => {
    if (lines) await writeFile(path.join(dir, 'mountinfo'), `${[base, ...lines].join('\n')}\n`);
    const script = `set -u\nC=${C}\n${scripts.top}if top ${dir}; then echo ours; else echo not; fi\necho went-on\n`;
    const { stdout, stderr } = await run('/bin/sh', ['-c', script]);
    expect(stdout).toMatch(/went-on\n$/);
    // Nothing for a removal's error message to pick up.
    expect(stderr).toBe('');
    return stdout.split('\n')[0]!;
  };
  const ours = line(20, 10, '/local/tmp/wirescry-cacerts');
  const other = (id: number, parent: number) => line(id, parent, '/local/tmp/other-cacerts');

  it.skipIf(process.platform === 'win32')('is Wirescry’s alone, or on top of another tool’s', async () => {
    expect(await top([ours])).toBe('ours');
    expect(await top([line(20, 10, '/local/tmp/wirescry-cacerts//deleted')])).toBe('ours');
    expect(await top([other(20, 10), line(30, 20, '/local/tmp/wirescry-cacerts')])).toBe('ours');
    // Listed in any order.
    expect(await top([line(30, 20, '/local/tmp/wirescry-cacerts'), other(20, 10)])).toBe('ours');
    // Mounts elsewhere don't count.
    expect(await top([ours, line(40, 10, '/local/tmp/other-cacerts', '/system/fonts')])).toBe('ours');
  });

  it.skipIf(process.platform === 'win32')(
    'isn’t when another tool’s is on top, in any order, or on top too',
    async () => {
      expect(await top([ours, other(30, 20)])).toBe('not');
      expect(await top([other(30, 20), ours])).toBe('not');
      // Android 9: a mount stacked on a spread one shows twice, so two have nothing on them.
      const twice = [ours, line(21, 10, '/local/tmp/wirescry-cacerts'), other(30, 20)];
      expect(await top(twice)).toBe('not');
      expect(await top([...twice].reverse())).toBe('not');
      expect(await top([other(20, 10)])).toBe('not');
      expect(await top([])).toBe('not');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'isn’t for a process that’s gone, and the script goes on',
    async () => {
      expect(await top(undefined)).toBe('not');
    },
  );
});

describe.skipIf(process.platform === 'win32')(
  'The links Chrome needs (the script’s own functions, run by this computer’s sh)',
  () => {
    const store = '/apex/com.android.conscrypt/cacerts';
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-users-'));
      await mkdir(path.join(dir, '0', 'cacerts-added'), { recursive: true });
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));
    /** Runs `then` after the functions, with the users' folders in `dir`, and Android's commands stubbed. */
    const users = async (then: string): Promise<string[]> => {
      const stubs = ['chown', 'chcon', 'am'].map((c) => `${c}() { echo "${c} $*" >> ${dir}/log; }`);
      stubs.push('getprop() { echo 36; }');
      // Without a timeout command (a function can't be run by one).
      const functions = scripts.users
        .replaceAll('/data/misc/user/', `${dir}/`)
        .replace('command -v timeout', 'false');
      const script = `set -u\nC=${store}\n${stubs.join('\n')}\n${functions}${then}\n`;
      const { stdout } = await run('/bin/sh', ['-c', script]);
      return stdout.trim().split('\n');
    };
    const added = (user: string, ...file: string[]) => path.join(dir, user, 'cacerts-added', ...file);

    it('links the certificate for every Android user, making the folder where there’s none', async () => {
      await mkdir(path.join(dir, '10'));
      await users('link_users 0322822d.1; tell_apps');
      for (const user of ['0', '10']) {
        expect(await readdir(added(user))).toEqual(['0322822d.77']);
        expect(await readlink(added(user, '0322822d.77'))).toBe(`${store}/0322822d.1`);
      }
      const log = await readFile(path.join(dir, 'log'), 'utf8');
      // The link itself (-h), never the certificate it leads to.
      expect(log).toContain(`chcon -h u:object_r:system_file:s0 ${added('0', '0322822d.77')}`);
      expect(log).toContain(`chown -h system:system ${added('10', '0322822d.77')}`);
      expect(log).toContain('am broadcast -a android.security.action.TRUST_STORE_CHANGED');
    });

    it('takes only its own links away, never a certificate or link of the user’s', async () => {
      await users('link_users 0322822d.0');
      await writeFile(added('0', '0322822d.0'), 'the user’s');
      await writeFile(added('0', 'aaaaaaaa.77'), 'a file with that number');
      await symlink('/sdcard/else', added('0', 'bbbbbbbb.77'));
      await symlink(`${store}/0322822d.0`, added('0', 'cccccccc.0'));
      await users('unlink_users');
      expect((await readdir(added('0'))).sort()).toEqual([
        '0322822d.0',
        'aaaaaaaa.77',
        'bbbbbbbb.77',
        'cccccccc.0',
      ]);
    });

    it('says it couldn’t when a file is in the link’s place, and leaves the file', async () => {
      await writeFile(added('0', '0322822d.77'), 'the user’s');
      expect(
        await users('unlink_users; if link_users 0322822d.0 2>/dev/null; then echo yes; else echo no; fi'),
      ).toEqual(['no']);
      expect((await lstat(added('0', '0322822d.77'))).isFile()).toBe(true);
    });

    it('doesn’t wait long for Android to pass the news on, and lets it finish', async () => {
      const began = Date.now();
      // A program, as on Android: a function in the background keeps dash's output open.
      await writeFile(path.join(dir, 'am'), `#!/bin/sh\nsleep 8\necho told >> ${dir}/log\n`, { mode: 0o755 });
      expect(await users(`unset -f am; PATH=${dir}:$PATH; tell_apps; echo went-on`)).toEqual(['went-on']);
      expect(Date.now() - began).toBeLessThan(7000);
      await expect
        .poll(() => readFile(path.join(dir, 'log'), 'utf8').catch(() => ''), { timeout: 15_000 })
        .toContain('told');
    }, 30_000);

    it('tells Android 7 by the name it knows, and Android 8 on by the new one', async () => {
      const told = async (sdk: number) => {
        await users(`getprop() { [ "$1" = ro.build.version.sdk ] && echo ${sdk}; }; tell_apps`);
        return (await readFile(path.join(dir, 'log'), 'utf8')).trim().split('\n').at(-1);
      };
      expect(await told(25)).toBe('am broadcast -a android.security.STORAGE_CHANGED');
      expect(await told(26)).toBe('am broadcast -a android.security.action.TRUST_STORE_CHANGED');
    });

    it('does nothing without Android users, and doesn’t fail', async () => {
      await rm(path.join(dir, '0'), { recursive: true });
      expect(await users('unlink_users; link_users 0322822d.0 && echo fine')).toEqual(['fine']);
      expect(await readdir(dir)).toEqual([]);
    });
  },
);

describe('The system store through Android setup', () => {
  let dir: string;
  let emulator: FakeDeviceState;
  let devices: FakeDeviceState[];
  let fake: Awaited<ReturnType<typeof startDeviceServer>>;
  let current: { cert: string; spki: string };
  const started: AndroidSetup[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wirescry-system-store-'));
    emulator = fakeDeviceState('emulator-5554', {
      'ro.boot.qemu': '1',
      'ro.boot.qemu.avd_name': 'Root_API_36',
    });
    emulator.systemStore = fakeSystemStore();
    devices = [emulator];
    fake = await startDeviceServer(devices);
    current = { cert: ca.cert, spki: ca.spki };
  });
  afterEach(async () => {
    for (const setup of started.splice(0)) setup.stop();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function setup(options: { pollMs?: number; systemRetryMs?: number } = {}) {
    // Every note the device showed, in order.
    const notes: (string | undefined)[] = [];
    const android: AndroidSetup = new AndroidSetup({
      onStatusChange: () => {
        const note = android.status().devices[0]?.note;
        if (note !== notes.at(-1)) notes.push(note);
      },
      endpoint: () => fake.endpoint,
      findAdb: () => undefined,
      retryDelaysMs: [30],
      timeoutMs: 1000,
      capture: {
        listeners: fakeListeners(),
        recordsDir: path.join(dir, 'records'),
        readBackMs: 200,
        pollMs: options.pollMs ?? 60_000,
        systemRetryMs: options.systemRetryMs ?? 30,
        certificate: () => current,
        trustFile: path.join(dir, 'trust.json'),
      },
    });
    started.push(android);
    await android.start();
    const device = (): AndroidDevice | undefined => android.status().devices[0];
    await expect.poll(() => device()?.id).toBeTruthy();
    return { android, device, id: device()!.id!, notes };
  }
  /** Takes the emulator off the list and brings it back, as a restart does. */
  const restart = async (device: () => AndroidDevice | undefined, emptied = true) => {
    devices.splice(0);
    fake.update();
    await expect.poll(() => device()).toBeUndefined();
    if (emptied) emulator.systemStore!.mounted = false;
    emulator.transportId = (emulator.transportId ?? 1) + 10;
    devices.push(emulator);
    fake.update();
  };

  it('offers it on an emulator that allows root, adds it, and takes it out', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.captureDevice(id);
    await android.addToSystemStore(id);
    expect(device()!.systemStore).toBe('on');
    expect(emulator.systemStore!.cert?.trim()).toBe(ca.cert.trim());
    await android.removeFromSystemStore(id);
    expect(device()!.systemStore).toBe('off');
    expect(emulator.systemStore!.mounted).toBe(false);
  });

  it('never offers it, or asks su, on a phone', async () => {
    const phone = fakeDeviceState('R58');
    phone.systemStore = fakeSystemStore();
    devices.splice(0, 1, phone);
    const { android, device, id } = await setup();
    await android.captureDevice(id);
    expect(device()!.systemStore).toBeUndefined();
    expect(phone.commands).not.toContain('su 0 sh');
    await expect(android.addToSystemStore(id)).rejects.toThrow(/hasn’t read this device’s system store/);
    expect(phone.systemStore!.runs).toEqual([]);
  });

  it('doesn’t offer it on an emulator without su (a Google Play image), and asks only once', async () => {
    delete emulator.systemStore;
    const { android, device, id } = await setup();
    await expect.poll(() => emulator.commands.filter((c) => c === 'su 0 sh')).toHaveLength(1);
    await android.captureDevice(id);
    expect(device()!.systemStore).toBeUndefined();
    await expect(android.addToSystemStore(id)).rejects.toThrow(/allows root/);
    await expect(android.removeFromSystemStore(id)).rejects.toThrow(/allows root/);
    expect(emulator.commands.filter((c) => c === 'su 0 sh')).toHaveLength(1);
  });

  it('adds it again when the emulator comes back after a restart', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.addToSystemStore(id);
    await restart(device);
    await expect.poll(() => emulator.systemStore!.mounted).toBe(true);
    await expect.poll(() => device()?.systemStore).toBe('on');
    expect(emulator.systemStore!.runs.filter((r) => r === 'add')).toHaveLength(2);
  });

  it('doesn’t add it again after it was taken out', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.addToSystemStore(id);
    await android.removeFromSystemStore(id);
    await restart(device);
    await expect.poll(() => device()?.systemStore).toBe('off');
    expect(emulator.systemStore!.runs.filter((r) => r === 'add')).toHaveLength(1);
  });

  it('keeps one found there at start, and puts the new one in after a certificate reset', async () => {
    emulator.systemStore = { mounted: true, cert: ca.cert, runs: [] };
    const { android, device } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('on');
    expect(emulator.systemStore.runs).not.toContain('add');
    current = other;
    android.certificateChanged();
    await expect.poll(() => emulator.systemStore!.cert?.trim()).toBe(other.cert.trim());
    await expect.poll(() => device()?.systemStore).toBe('on');
    // After a restart it's the new one that goes back.
    await restart(device);
    await expect.poll(() => device()?.systemStore).toBe('on');
    expect(emulator.systemStore.cert?.trim()).toBe(other.cert.trim());
  });

  it('puts the new one in when it finds an older one of Wirescry’s', async () => {
    emulator.systemStore = { mounted: true, cert: other.cert, runs: [] };
    const { device } = await setup();
    await expect.poll(() => emulator.systemStore!.cert?.trim()).toBe(ca.cert.trim());
    await expect.poll(() => device()?.systemStore).toBe('on');
  });

  it('adds it back while capturing when the store empties under it (zygote restarted)', async () => {
    const { android, device, id } = await setup({ pollMs: 50 });
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.captureDevice(id);
    await android.addToSystemStore(id);
    emulator.systemStore!.mounted = false;
    await expect.poll(() => emulator.systemStore!.mounted).toBe(true);
    // Shown once it has read the store back after adding.
    await expect.poll(() => device()?.systemStore).toBe('on');
  });

  it('says why when adding fails, and stays off', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    emulator.systemStore!.failAdd = 'no nsenter';
    await expect(android.addToSystemStore(id)).rejects.toThrow(
      'Couldn’t add the certificate to the system store: no nsenter.',
    );
    expect(device()!.systemStore).toBe('off');
    expect(device()!.note).toBe('Couldn’t add the certificate to the system store: no nsenter.');
    expect(device()!.busy).toBeUndefined();
  });

  it('shows the emulator busy while it adds it', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    const busy: unknown[] = [];
    emulator.onCommand = (command) => {
      if (command === 'su 0 sh') busy.push(device()!.busy);
    };
    await android.addToSystemStore(id);
    expect(busy[0]).toBe('system-store-add');
  });
  /** Holds the next script of this kind until released (within the commands' 1 s limit). */
  const hold = (kind: string) => {
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const arrived = new Promise<void>((r) => (reached = r));
    let once = false;
    emulator.systemStore!.before = (k) => {
      if (k !== kind || once) return;
      once = true;
      reached();
      return held;
    };
    return { arrived, release };
  };

  it('never puts it back after Remove, even when a read was running as Remove was asked', async () => {
    const { android, device, id } = await setup({ pollMs: 40 });
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.captureDevice(id);
    await android.addToSystemStore(id);
    // A poll's read, held after it has seen the certificate there.
    const read = hold('state');
    await read.arrived;
    const removing = android.removeFromSystemStore(id);
    read.release();
    await removing;
    expect(device()!.systemStore).toBe('off');
    const adds = emulator.systemStore!.runs.filter((r) => r === 'add').length;
    // Polls and a restart later: still out.
    await new Promise((r) => setTimeout(r, 300));
    await restart(device);
    await expect.poll(() => device()?.systemStore).toBe('off');
    await new Promise((r) => setTimeout(r, 200));
    expect(emulator.systemStore!.runs.filter((r) => r === 'add')).toHaveLength(adds);
    expect(emulator.systemStore!.mounted).toBe(false);
  });

  it('ends with the new certificate when Wirescry’s is reset while it’s being added', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    const adding = hold('add');
    const done = android.addToSystemStore(id);
    await adding.arrived;
    current = other;
    android.certificateChanged();
    adding.release();
    await done;
    await expect.poll(() => emulator.systemStore!.cert?.trim()).toBe(other.cert.trim());
    await expect.poll(() => device()?.systemStore).toBe('on');
  });

  it('ends with the new certificate when Wirescry’s is reset while it’s being read', async () => {
    emulator.systemStore = { mounted: true, cert: ca.cert, runs: [] };
    const read = hold('state');
    const { android, device } = await setup();
    await read.arrived;
    // The device's first check is done meanwhile: only the reset can make it read again.
    await new Promise((r) => setTimeout(r, 300));
    current = other;
    android.certificateChanged();
    read.release();
    await expect.poll(() => emulator.systemStore!.cert?.trim()).toBe(other.cert.trim());
    await expect.poll(() => device()?.systemStore).toBe('on');
  });

  it('tries a failed read again without a note, and says so only if it keeps failing', async () => {
    emulator.systemStore!.failStates = 2;
    const { device, notes } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    expect(notes.filter(Boolean)).toEqual([]);
    expect(emulator.systemStore!.runs.filter((r) => r === 'state')).toHaveLength(3);
  });

  it('says why it can’t read the store after five tries, then tries less often till it reads', async () => {
    emulator.systemStore!.failStates = 100;
    const { device } = await setup();
    await expect.poll(() => device()?.note).toMatch(/Couldn’t read the system store: su: busy/);
    expect(device()!.systemStore).toBeUndefined();
    // Retries every 30 ms at first, then every 600 ms.
    await new Promise((r) => setTimeout(r, 200));
    expect(emulator.systemStore!.runs.filter((r) => r === 'state')).toHaveLength(5);
    emulator.systemStore!.failStates = 0;
    await expect.poll(() => device()?.systemStore, { timeout: 2000 }).toBe('off');
    expect(device()!.note).toBeUndefined();
  });

  it('clears refusals from before it was added: they aren’t the apps’ doing', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.captureDevice(id);
    android.certificateRefused(id, 'api.example.com');
    await expect.poll(() => device()?.refused?.count).toBe(1);
    await android.addToSystemStore(id);
    expect(device()!.refused).toBeUndefined();
  });

  it('shows the emulator busy removing while it takes it out', async () => {
    const { android, device, id } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('off');
    await android.addToSystemStore(id);
    const removing = hold('remove');
    const done = android.removeFromSystemStore(id);
    await removing.arrived;
    expect(device()!.busy).toBe('system-store-remove');
    removing.release();
    await done;
    expect(device()!.busy).toBeUndefined();
  });
  it('stays out when Remove is asked for while it’s being added', async () => {
    const { android, device, id } = await setup({ pollMs: 40 });
    await expect.poll(() => device()?.systemStore).toBe('off');
    const adding = hold('add');
    const added = android.addToSystemStore(id);
    await adding.arrived;
    const removed = android.removeFromSystemStore(id);
    adding.release();
    await added;
    await removed;
    expect(device()!.systemStore).toBe('off');
    // Polls, and a restart: still out.
    await new Promise((r) => setTimeout(r, 300));
    await restart(device);
    await expect.poll(() => device()?.systemStore).toBe('off');
    await new Promise((r) => setTimeout(r, 200));
    expect(emulator.systemStore!.runs.filter((r) => r === 'add')).toHaveLength(1);
    expect(emulator.systemStore!.mounted).toBe(false);
  });

  it('tries an older one’s replacement once, not over and over, when adding fails', async () => {
    emulator.systemStore = { mounted: true, cert: ca.cert, runs: [], failAdd: 'no nsenter' };
    current = other;
    const { device } = await setup();
    await expect.poll(() => device()?.systemStore).toBe('old');
    await expect.poll(() => emulator.systemStore!.runs.filter((r) => r === 'add').length).toBe(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(emulator.systemStore!.runs.filter((r) => r === 'add')).toHaveLength(1);
    expect(device()!.busy).toBeUndefined();
  });
});
