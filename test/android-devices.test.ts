/** Reading devices: their names, Android versions and identities, from real and made-up properties. */
import { describe, expect, it } from 'vitest';
import type { AdbDeviceLine, AdbEndpoint, ShellResult } from '../src/backend/android/adb-client';
import {
  cleanText,
  devicesFrom,
  identityOf,
  infoKey,
  isNetworkSerial,
  parseGetprop,
  readDeviceInfo,
  TOO_OLD,
  type DeviceInfo,
  type DeviceIo,
} from '../src/backend/android/devices';
import { loadRecording, startFakeAdb } from './fake-adb';

const ENDPOINT: AdbEndpoint = { host: '127.0.0.1', port: 1 };

/** A fake shell answering getprop and android_id from these values. */
function shellWith(
  props: Record<string, string>,
  androidId = 'abc123',
  fail?: string,
  features = ['shell_v2', 'cmd'],
): DeviceIo {
  return { features: async () => features, shell: shellFor(props, androidId, fail) };
}

function shellFor(props: Record<string, string>, androidId: string, fail?: string) {
  return async (_e: AdbEndpoint, _s: string, command: string): Promise<ShellResult> => {
    if (fail) return { stdout: '', stderr: fail, exitCode: 1 };
    if (command === 'getprop') {
      return {
        stdout:
          Object.entries(props)
            .map(([k, v]) => `[${k}]: [${v}]`)
            .join('\n') + '\n',
        stderr: '',
        exitCode: 0,
      };
    }
    if (command === 'settings get secure android_id')
      return { stdout: `${androidId}\n`, stderr: '', exitCode: 0 };
    throw new Error(`unexpected ${command}`);
  };
}

const line = (
  serial: string,
  state = 'device',
  fields: Record<string, string> = { transport_id: '1' },
): AdbDeviceLine => ({
  serial,
  state,
  fields,
});

describe('Reading a device', () => {
  it('reads the real emulator: its AVD name, API level, and an identity', async () => {
    const fake = await startFakeAdb({ recordings: [loadRecording('android-setup')] });
    try {
      const info = await readDeviceInfo(fake.endpoint, 'emulator-5554');
      expect(info).toEqual({
        label: 'Medium Phone API 37.0',
        emulator: true,
        apiLevel: 37,
        identityParts: ['EMULATOR37X2X13X0', '0123456789abcde', 'Medium_Phone_API_37.0'],
      });
    } finally {
      await fake.close();
    }
  });

  it.each([
    [{ 'ro.product.model': 'Pixel 8', 'ro.product.manufacturer': 'Google' }, 'Pixel 8'],
    [{ 'ro.product.model': 'SM-S918B', 'ro.product.manufacturer': 'samsung' }, 'samsung SM-S918B'],
    [{ 'ro.product.model': 'moto g power', 'ro.product.manufacturer': 'motorola' }, 'motorola moto g power'],
    [{ 'ro.product.model': 'OnePlus 12', 'ro.product.manufacturer': 'OnePlus' }, 'OnePlus 12'],
    [{}, 'R58M123'],
  ])('names a phone from %j as %j', async (props, label) => {
    const info = await readDeviceInfo(
      ENDPOINT,
      'R58M123',
      shellWith({ 'ro.build.version.sdk': '34', ...props }),
    );
    expect(info.label).toBe(label);
    expect(info.emulator).toBe(false);
  });

  it('recognises an older emulator by ro.kernel.qemu', async () => {
    const info = await readDeviceInfo(
      ENDPOINT,
      'emulator-5556',
      shellWith({
        'ro.kernel.qemu': '1',
        'ro.kernel.qemu.avd_name': 'Pixel_4_API_30',
        'ro.build.version.sdk': '30',
      }),
    );
    expect(info).toMatchObject({ label: 'Pixel 4 API 30', emulator: true, apiLevel: 30 });
  });

  it('leaves out placeholder serials and an unset android_id from the identity', async () => {
    for (const serial of ['0123456789ABCDEF', 'unknown', '']) {
      const info = await readDeviceInfo(ENDPOINT, 'x', shellWith({ 'ro.serialno': serial }, 'null'));
      expect(info.identityParts).toEqual(['', '', '']);
    }
  });

  it('cleans what a device says before showing it', async () => {
    const info = await readDeviceInfo(
      ENDPOINT,
      'x',
      shellWith({
        'ro.product.model': `Evil\u202e\u0007 ${'x'.repeat(300)}`,
        'ro.product.manufacturer': 'Google',
      }),
    );
    // eslint-disable-next-line no-control-regex -- checking a control character is gone
    expect(info.label).not.toMatch(/[\u202e\u0007]/);
    expect(info.label.length).toBeLessThanOrEqual(100);
  });

  it('fails when the device refuses a command', async () => {
    await expect(readDeviceInfo(ENDPOINT, 'x', shellWith({}, 'a', 'permission denied'))).rejects.toThrow(
      'permission denied',
    );
  });

  it('marks a device without shell v2 as too old, without running anything on it', async () => {
    const io = shellWith({}, 'a', undefined, ['cmd']);
    let ran = false;
    const info = await readDeviceInfo(ENDPOINT, 'emulator-5560', {
      features: io.features,
      shell: async () => {
        ran = true;
        throw new Error('no shell v2');
      },
    });
    expect(info).toMatchObject({ unsupported: TOO_OLD, emulator: true, identityParts: ['', '', ''] });
    expect(ran).toBe(false);
    const l = line('emulator-5560');
    expect(devicesFrom([l], new Map([[infoKey(l), info]]))[0]!.unsupported).toBe(TOO_OLD);
  });

  it('ignores an API level that is not a number', async () => {
    const info = await readDeviceInfo(ENDPOINT, 'x', shellWith({ 'ro.build.version.sdk': 'Baklava' }));
    expect(info.apiLevel).toBeUndefined();
  });
});

describe('Parsing getprop', () => {
  it('reads [key]: [value] lines and skips the rest', () => {
    expect([...parseGetprop('[a]: [1]\n[b.c]: []\ngarbage\n[d]: [x y]\r\n')]).toEqual([
      ['a', '1'],
      ['b.c', ''],
      ['d', 'x y'],
    ]);
  });
});

describe('Cleaning device text', () => {
  it.each([
    ['  Pixel   8 ', 'Pixel 8'],
    ['a\nb\tc', 'a b c'],
    ['a\rb\fc\vd', 'a b c d'],
    ['\u200b\u202a', undefined],
    [undefined, undefined],
  ])('turns %j into %j', (input, output) => {
    expect(cleanText(input)).toBe(output);
  });

  it('caps by characters, not bytes', () => {
    expect(cleanText('é'.repeat(150))).toBe('é'.repeat(100));
  });

  it('removes hidden characters before the cap, so they never use it up', () => {
    expect(cleanText(`${'\u00ad'.repeat(150)}Pixel 8`)).toBe('Pixel 8');
  });

  it('never cuts a flag or an emoji in half at the cap', () => {
    expect(cleanText(`${'a'.repeat(99)}🇬🇧`)).toBe('a'.repeat(99));
    expect(cleanText(`${'a'.repeat(98)}🇬🇧`)).toBe(`${'a'.repeat(98)}🇬🇧`);
    expect(cleanText(`${'a'.repeat(99)}👋🏽`)).toBe('a'.repeat(99));
  });

  it('never ends on a space where the cap cuts', () => {
    expect(cleanText(`${'a'.repeat(99)} b`)).toBe('a'.repeat(99));
  });

  it.each([
    ['a soft hyphen', 'Pi\u00adxel 8'],
    ['an Arabic letter mark, which reorders text', 'Pixel\u061c 8'],
    ['a word joiner and invisible operators', 'Pi\u2060x\u2062el 8'],
    ['a byte order mark', '\ufeffPixel 8'],
    ['a variation selector', 'Pixel\ufe0f 8'],
    ['tag characters, which can spell out hidden text', 'Pixel\u{E0049}\u{E0047} 8'],
    ['a Hangul filler, which shows as nothing', 'Pixel\u3164 8'],
    ['a C1 control', 'Pixel\u0085 8'],
    ['a line separator', 'Pixel\u2028 8'],
  ])('removes %s', (_, input) => {
    expect(cleanText(input)).toBe('Pixel 8');
  });

  it('gives nothing for a name of only hidden characters', () => {
    expect(cleanText('\u00ad\u061c\u{E0041}\ufeff')).toBeUndefined();
  });

  it('keeps what a name can rightly hold: other scripts, accents, symbols and emoji', () => {
    for (const name of [
      'Galaxy S24 Ultra',
      'Pixel 8 — Büro',
      'ギャラクシー',
      '갤럭시 노트',
      'هاتف',
      '📱 Phone',
      'Moto G (5G)',
    ])
      expect(cleanText(name)).toBe(name);
    // A no-break space is still a space.
    expect(cleanText('Pixel\u00a08')).toBe('Pixel 8');
  });
});

describe('The device list', () => {
  const pixel: DeviceInfo = {
    label: 'Pixel 8',
    emulator: false,
    apiLevel: 34,
    identityParts: ['SER1', 'aid1', ''],
  };

  it('shows each state plainly', () => {
    const devices = devicesFrom(
      [
        line('a', 'device'),
        line('b', 'unauthorized'),
        line('c', 'authorizing'),
        line('d', 'offline'),
        line('e', 'no permissions (missing udev rules? user is in the plugdev group); see [http://x]'),
        line('f', 'bootloader'),
      ],
      new Map(),
    );
    expect(devices.map((d) => [d.serial, d.state, d.stateText])).toEqual([
      ['a', 'ready', undefined],
      ['b', 'unauthorized', undefined],
      ['c', 'connecting', undefined],
      ['d', 'offline', undefined],
      ['e', 'no-permissions', undefined],
      ['f', 'other', 'bootloader'],
    ]);
  });

  it("cleans hidden characters out of the server's model", () => {
    // A serial is printable ASCII (parseDeviceList refuses others), and is used as it is.
    const l = line('R58', 'device', { model: 'Pixel\u061c_8\u{E0041}', transport_id: '3' });
    expect(devicesFrom([l], new Map())[0]).toMatchObject({ serial: 'R58', label: 'Pixel 8' });
  });

  it("uses the server's model until the device has been read, then what was read", () => {
    const l = line('R58', 'device', { model: 'Pixel_8', transport_id: '3' });
    expect(devicesFrom([l], new Map())[0]).toMatchObject({ label: 'Pixel 8', emulator: false });
    expect(devicesFrom([l], new Map([[infoKey(l), pixel]]))[0]).toEqual({
      serial: 'R58',
      state: 'ready',
      label: 'Pixel 8',
      emulator: false,
      apiLevel: 34,
      id: identityOf(pixel.identityParts),
    });
  });

  it('marks devices older than Android 7 as unsupported', () => {
    const l = line('old');
    const [device] = devicesFrom([l], new Map([[infoKey(l), { ...pixel, apiLevel: 23 }]]));
    expect(device!.unsupported).toMatch(/Android 7/);
    const [ok] = devicesFrom([l], new Map([[infoKey(l), { ...pixel, apiLevel: 24 }]]));
    expect(ok!.unsupported).toBeUndefined();
  });

  it('shows why a device could not be read', () => {
    const l = line('x');
    expect(devicesFrom([l], new Map([[infoKey(l), { error: 'nope' }]]))[0]).toMatchObject({ error: 'nope' });
  });

  it('keeps the same identity across transports, and tells two copies of one emulator apart', () => {
    const a = line('emulator-5554', 'device', { transport_id: '1' });
    const b = line('emulator-5556', 'device', { transport_id: '2' });
    const avd: DeviceInfo = {
      label: 'Pixel',
      emulator: true,
      identityParts: ['EMU', 'same', 'Pixel_API_34'],
    };
    const one = devicesFrom([a], new Map([[infoKey(a), avd]]));
    const later = devicesFrom(
      [{ ...a, fields: { transport_id: '9' } }],
      new Map([[infoKey({ ...a, fields: { transport_id: '9' } }), avd]]),
    );
    expect(one[0]!.id).toBe(later[0]!.id);
    const both = devicesFrom(
      [a, b],
      new Map([
        [infoKey(a), avd],
        [infoKey(b), avd],
      ]),
    );
    expect(both[0]!.id).not.toBe(both[1]!.id);
    expect(both.every((d) => d.id)).toBe(true);
  });

  it('gives no identity to a device with nothing to tell it apart', () => {
    const l = line('x');
    expect(
      devicesFrom([l], new Map([[infoKey(l), { ...pixel, identityParts: ['', '', ''] }]]))[0]!.id,
    ).toBeUndefined();
    expect(identityOf(['', '', ''])).toBeUndefined();
  });

  it('never uses the transport serial alone as the identity', () => {
    const l = line('emulator-5554');
    const [d] = devicesFrom([l], new Map([[infoKey(l), pixel]]));
    expect(d!.id).not.toContain('emulator-5554');
    expect(d!.id).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('Devices on Wi-Fi', () => {
  it('knows network transports by their serial', () => {
    for (const serial of [
      '192.168.1.20:5555',
      'phone.lan:37155',
      '[fe80::1]:5555',
      '[fe80::1%wlan0]:5555',
      'adb-35121FDJH000R8-xyMD0H._adb-tls-connect._tcp',
      'adb-35121FDJH000R8-xyMD0H._adb-tls-connect._tcp.',
    ]) {
      expect(isNetworkSerial(serial), serial).toBe(true);
    }
    // Loopback: Android containers, and emulators reached with adb connect.
    for (const serial of [
      'emulator-5554',
      'R58M123ABC',
      '0a388e93',
      '',
      'a b:5555',
      'localhost:5555',
      '127.0.0.1:5555',
      '[::1]:5555',
    ]) {
      expect(isNetworkSerial(serial), serial).toBe(false);
    }
  });
});

it('never asks about Wi-Fi for an emulator, whatever its serial', () => {
  const line = {
    serial: '192.168.56.101:5555',
    state: 'device',
    fields: { transport_id: '1' },
  } as AdbDeviceLine;
  const info = new Map([
    [infoKey(line), { label: 'Pixel', emulator: true, apiLevel: 35, identityParts: ['s', 'a', 'avd'] }],
  ]);
  expect(devicesFrom([line], info)[0]?.wireless).toBeUndefined();
  const phone = new Map([[infoKey(line), { ...info.get(infoKey(line))!, emulator: false }]]);
  expect(devicesFrom([line], phone)[0]?.wireless).toBe(true);
});
