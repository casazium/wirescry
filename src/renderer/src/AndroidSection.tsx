import { useState } from 'react';
import { HIDE_ANDROID_SYSTEM_QUERY, isAndroidSystemHost } from '../../shared/android-system';
import type { AndroidDevice, ProxyStatus, RefusedConnections } from '../../shared/api';
import type { Command } from './api-client';

type CopyButtonType = (props: { text: string }) => React.JSX.Element;

interface Props {
  status: ProxyStatus;
  connected?: boolean;
  send?: (command: Command) => Promise<unknown>;
  CopyButton?: CopyButtonType;
  /** Opens Traffic with this search. */
  onShowTraffic?: (query: string) => void;
}

/** App hosts named in the summary; the rest are counted. */
const NAMED_HOSTS = 5;

const connections = (n: number): string => (n === 1 ? '1 connection' : `${n} connections`);

/** What refused Wirescry's certificate while capturing: apps' hosts first, then Android's own services. */
function RefusedSummary({
  refused,
  trusted,
  systemStore,
}: {
  refused: RefusedConnections | undefined;
  /** Whether a browser on the device was seen to trust the certificate; undefined when unknown. */
  trusted: boolean | undefined;
  /** Whether the certificate is in the emulator's system store (AndroidDevice.systemStore). */
  systemStore?: AndroidDevice['systemStore'];
}): React.JSX.Element | null {
  const hosts = refused?.hosts ?? [];
  const apps = hosts.filter((h) => !isAndroidSystemHost(h.host));
  const system = hosts.filter((h) => isAndroidSystemHost(h.host)).reduce((sum, h) => sum + h.count, 0);
  // Refusals past the kept hosts can't be placed: count them with the apps.
  const appCount = (refused?.count ?? 0) - system;
  const named = apps
    .slice(0, NAMED_HOSTS)
    .map(
      (h) => h.host || (h.count === 1 ? 'a connection without a hostname' : 'connections without a hostname'),
    );
  const more = apps.length - named.length;
  if (appCount <= 0 && system === 0) return null;
  return (
    <div className="device-refused">
      {appCount > 0 && (
        <p>
          {connections(appCount)} refused Wirescry’s certificate
          {named.length > 0 ? `: ${named.join(', ')}${more > 0 ? `, and ${more} more` : ''}` : ''}.{' '}
          {systemStore === 'on'
            ? 'The apps making them refuse even the system store’s certificates, for example because they pin their own.'
            : trusted === false
              ? 'Install the certificate first (the steps above). Apps that still refuse it after that don’t trust certificates you install.'
              : 'The apps making them don’t trust certificates you install.'}{' '}
          For your own app, see “Your own app” above.
        </p>
      )}
      {system > 0 && (
        <p className="muted">
          {connections(system)} from Android’s own services refused it too
          {systemStore === 'on' ? '' : '. They never trust certificates you install'}, so those services may
          not work while capturing.
        </p>
      )}
    </div>
  );
}

/**
 * Lets a debug build trust user-installed certificates (Android 7+ apps don't by default):
 * debug-overrides apply only while android:debuggable is true, and add to the app's other trust
 * anchors (developer.android.com/privacy-and-security/security-config).
 */
const NETWORK_CONFIG = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <debug-overrides>
        <trust-anchors>
            <certificates src="user" />
        </trust-anchors>
    </debug-overrides>
</network-security-config>
`;
const MANIFEST_ATTRIBUTE = 'android:networkSecurityConfig="@xml/network_security_config"';

/**
 * Where Security settings lead to Encryption & credentials, by Android version. Measured on
 * emulators: Security on 11 (API 30), Security › More security settings on 13 (API 33), More
 * security & privacy on 17 (API 37). Not measured: 12 (API 31–32) and 14 to 16 (API 34–36), and a
 * device whose version isn't known yet, so those get the alternatives too.
 */
function securityPath(apiLevel: number | undefined): React.JSX.Element {
  if (apiLevel === 30) {
    return (
      <>
        <strong>Security</strong> ›{' '}
      </>
    );
  }
  if (apiLevel === 31 || apiLevel === 32) {
    return (
      <>
        <strong>Security</strong> (then <strong>Advanced settings</strong>, if shown) ›{' '}
      </>
    );
  }
  if (apiLevel === undefined || apiLevel <= 36) {
    return (
      <>
        <strong>Security</strong> (or <strong>Security &amp; privacy</strong>) ›{' '}
        <strong>More security settings</strong> (or <strong>More security &amp; privacy</strong>) ›{' '}
      </>
    );
  }
  return (
    <>
      <strong>More security &amp; privacy</strong> ›{' '}
    </>
  );
}

/** Getting the device to trust Wirescry's certificate, and the app snippet. */
function CertificateSteps({
  device,
  certificate,
  disabled,
  run,
  CopyButton,
}: {
  device: AndroidDevice;
  certificate: ProxyStatus['certificate'];
  disabled: boolean;
  run: (command: Command, then?: (value: unknown) => void) => void;
  CopyButton?: CopyButtonType;
}): React.JSX.Element | null {
  const [sentNote, setSentNote] = useState<string>();
  const [checkNote, setCheckNote] = useState<string>();
  const id = device.id;
  if (!id || !device.certificate) return null;
  const { trusted, sent } = device.certificate;
  const showInstalled = (
    <button
      type="button"
      className="link"
      disabled={disabled}
      onClick={() => run({ command: 'androidShowCertificates', deviceId: id })}
    >
      installed certificates
    </button>
  );
  const check = (label: string): React.JSX.Element => (
    <button
      type="button"
      className="secondary"
      disabled={disabled}
      onClick={() => {
        setCheckNote(undefined);
        run({ command: 'androidCheckCertificate', deviceId: id }, (value) => {
          const reply = value as { browser?: string } | undefined;
          setCheckNote(
            reply?.browser === 'default'
              ? 'Opened in the device’s default browser, as it has no Chrome. A browser other than Chrome may not use certificates installed in Settings.'
              : undefined,
          );
        });
      }}
    >
      {label}
    </button>
  );
  // Android 11 moved installing CA certificates into its own screen (API 30).
  const older = device.apiLevel !== undefined && device.apiLevel < 30;
  return (
    <div className="device-https">
      {trusted ? (
        <p role="status">
          Wirescry’s check passed in a browser on this device (Chrome, if it has Chrome), so HTTPS from that
          browser shows in Traffic. Apps trust the certificate only if they say so: see{' '}
          <strong>Your own app</strong>. To remove the certificate, open the device’s {showInstalled}.
        </p>
      ) : (
        <>
          <p>To read this device’s HTTPS traffic, install Wirescry’s certificate on it:</p>
          <ol>
            <li>
              <div className="step-row">
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() =>
                    run({ command: 'androidSendCertificate', deviceId: id }, (value) => {
                      const reply = value as { settingsOpened?: boolean } | undefined;
                      setSentNote(
                        reply?.settingsOpened
                          ? 'Sent. Security settings are open on the device.'
                          : 'Sent. Open Settings on the device.',
                      );
                    })
                  }
                >
                  {device.busy === 'sending' ? 'Sending…' : 'Send certificate'}
                </button>
                <span className="muted" role="status">
                  {sent
                    ? (sentNote ?? 'Sent to the device’s Downloads.')
                    : 'Copies it to the device’s Downloads and opens Security settings there.'}
                </span>
              </div>
            </li>
            <li>
              {older ? (
                <>
                  On the device: <strong>Security &amp; location</strong> (or <strong>Security</strong>) ›{' '}
                  <strong>Advanced</strong> › <strong>Encryption &amp; credentials</strong> ›{' '}
                  <strong>Install from SD card</strong> (or <strong>Install from storage</strong>), then{' '}
                  <span aria-label="the menu">☰</span> › <strong>Downloads</strong> ›{' '}
                  <strong>Wirescry-CA.crt</strong>, and give it any name. If the device has no screen lock, it
                  asks you to set one first.
                </>
              ) : (
                <>
                  On the device: {securityPath(device.apiLevel)}
                  <strong>Encryption &amp; credentials</strong> › <strong>Install a certificate</strong> ›{' '}
                  <strong>CA certificate</strong> › <strong>Install anyway</strong>, then pick{' '}
                  <strong>Wirescry-CA.crt</strong> (if it isn’t listed: <span aria-label="the menu">☰</span>{' '}
                  › <strong>Downloads</strong>).
                </>
              )}{' '}
              <span className="muted">
                Names vary between devices: search Settings for “CA certificate” or “Install certificates”.
              </span>
            </li>
            <li>
              To be sure it’s Wirescry’s, find it in the device’s {showInstalled}: it’s named{' '}
              <strong>{certificate.commonName}</strong>, with SHA-256{' '}
              <code className="wrap">{certificate.sha256}</code>.
            </li>
            <li>
              <div className="step-row">
                {check('Check in Chrome')}
                <span className="muted">
                  Opens Wirescry’s page on the device. This says so here once Chrome there trusts the
                  certificate. If Chrome shows its welcome screens first, finish them and press this again.
                </span>
              </div>
            </li>
          </ol>
        </>
      )}
      {trusted && <p>{check('Check again in the browser')}</p>}
      {checkNote && (
        <p className="muted" role="status">
          {checkNote}
        </p>
      )}
      <details>
        <summary>Your own app</summary>
        <p>
          Apps don’t trust certificates you install unless they say so. For your own app’s debug builds, add{' '}
          <code>res/xml/network_security_config.xml</code>:
        </p>
        <div className="snippet">
          <pre className="code">{NETWORK_CONFIG}</pre>
          {CopyButton && <CopyButton text={NETWORK_CONFIG} />}
        </div>
        <p>
          and point to it from the <code>&lt;application&gt;</code> element in{' '}
          <code>AndroidManifest.xml</code>:
        </p>
        <div className="snippet">
          <pre className="code">{MANIFEST_ATTRIBUTE}</pre>
          {CopyButton && <CopyButton text={MANIFEST_ATTRIBUTE} />}
        </div>
        <p className="muted">
          It applies only to debuggable builds. Other apps on the device, such as Google’s, keep refusing
          Wirescry’s certificate while capturing.
        </p>
      </details>
    </div>
  );
}

/**
 * An emulator that allows root: Wirescry's certificate in its system store, which apps trust
 * without opting in (system-store.ts). Measured on Google APIs emulators, API 33, 36 and 37: an
 * app targeting API 35 or 37 with no network security config trusted it, and so did Chrome.
 */
function SystemStoreSteps({
  device,
  disabled,
  run,
}: {
  device: AndroidDevice;
  disabled: boolean;
  run: (command: Command) => void;
}): React.JSX.Element | null {
  const id = device.id;
  const state = device.systemStore;
  if (!id || !state) return null;
  const adding = device.busy === 'system-store-add';
  const removing = device.busy === 'system-store-remove';
  if (state === 'off') {
    if (!device.capture) return null;
    return (
      <div className="device-system-store">
        <div className="step-row">
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() => run({ command: 'androidAddToSystemStore', deviceId: id })}
          >
            {adding ? 'Adding…' : 'Trust in all apps'}
          </button>
          <span className="muted">
            This emulator allows root, so Wirescry can add its certificate to the system store, which all apps
            trust, not just your own. Nothing to do on the emulator. It lasts until the emulator restarts, and
            Wirescry adds it again when the emulator is back.
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="device-system-store">
      <p role="status">
        {state === 'on'
          ? 'Wirescry’s certificate is in this emulator’s system store, so apps trust it without opting in. Apps that pin their own certificates still refuse it.'
          : adding
            ? 'Wirescry’s certificate has changed. Putting the new one in this emulator’s system store…'
            : 'An older certificate of Wirescry’s is in this emulator’s system store.'}
      </p>
      <div className="step-row">
        {state === 'old' && (
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            onClick={() => run({ command: 'androidAddToSystemStore', deviceId: id })}
          >
            Add the new one
          </button>
        )}
        <button
          type="button"
          className="secondary"
          disabled={disabled}
          onClick={() => run({ command: 'androidRemoveFromSystemStore', deviceId: id })}
        >
          {removing ? 'Removing…' : 'Remove from system store'}
        </button>
        <span className="muted">
          Apps already open keep trusting it until they restart. Restarting the emulator removes it
          everywhere.
        </span>
      </div>
    </div>
  );
}

/** What to do about a device that isn't ready, in plain words. */
function stateNote(device: AndroidDevice): string | undefined {
  switch (device.state) {
    case 'ready':
      return undefined;
    case 'unauthorized':
      return 'Waiting for you to allow USB debugging: accept the prompt on the device.';
    case 'connecting':
      return 'Connecting…';
    case 'offline':
      return 'Not answering. Unplug it and plug it in again, or restart the emulator.';
    case 'no-permissions':
      return 'This computer can’t open the device over USB: Linux needs udev rules for it.';
    case 'other':
      return device.stateText ? `In ${device.stateText} mode.` : undefined;
  }
}

/** The switch's wording, as refusals in Traffic name it. */
const LOCAL_ACCESS = 'Let this device reach this computer and its local networks';

/** One device's actions: Capture, Stop, Restore, Clear, and the destination switch. */
function DeviceActions({
  device,
  certificate,
  connected,
  send,
  CopyButton,
}: {
  device: AndroidDevice;
  certificate: ProxyStatus['certificate'];
  connected: boolean;
  send: (command: Command) => Promise<unknown>;
  CopyButton?: CopyButtonType;
}): React.JSX.Element | null {
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<string>();
  const [confirmWireless, setConfirmWireless] = useState(false);
  /** The user has agreed to capture over Wi-Fi, for the proxy confirmation that may follow. */
  const [wirelessOk, setWirelessOk] = useState(false);
  const id = device.id;
  if (!id || device.state !== 'ready') return null;
  const busy = device.busy !== undefined;
  const run = (command: Command, then?: (value: unknown) => void): void => {
    setError(undefined);
    send(command)
      .then((value) => then?.(value))
      .catch((e: Error) => setError(e.message));
  };
  const capture = (options: { replaceProxy?: string; wireless?: boolean } = {}): void => {
    setConfirm(undefined);
    setConfirmWireless(false);
    const wireless = options.wireless ?? wirelessOk;
    setWirelessOk(wireless);
    run(
      {
        command: 'androidCapture',
        deviceId: id,
        replaceProxy: options.replaceProxy,
        confirmWireless: wireless,
      },
      (value) => {
        const reply = value as
          { needsConfirmation?: string; needsWirelessConfirmation?: boolean } | undefined;
        if (reply?.needsWirelessConfirmation) setConfirmWireless(true);
        else if (reply?.needsConfirmation) setConfirm(reply.needsConfirmation);
      },
    );
  };
  const disabled = !connected || busy;
  return (
    <div className="device-actions">
      {device.leftover ? (
        <>
          <p className="note" role="status">
            Wirescry left this device set up last time, so its internet may not work. Resume carries on
            capturing it; Restore puts it back as it was.
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => run({ command: 'androidResume', deviceId: id })}
          >
            {device.busy === 'capturing' ? 'Resuming…' : 'Resume'}
          </button>{' '}
          <button
            type="button"
            disabled={disabled}
            onClick={() => run({ command: 'androidStop', deviceId: id })}
          >
            {device.busy === 'stopping' ? 'Restoring…' : 'Restore'}
          </button>
        </>
      ) : device.strayProxy ? (
        <>
          <p className="note" role="status">
            Its proxy is {device.strayProxy}, with nothing behind it that Wirescry knows of, so its internet
            may not work.
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => run({ command: 'androidClearProxy', deviceId: id })}
          >
            Clear proxy
          </button>
        </>
      ) : device.capture ? (
        <>
          <div className="step-row">
            <button
              type="button"
              disabled={disabled}
              onClick={() => run({ command: 'androidStop', deviceId: id })}
            >
              {device.busy === 'stopping' ? 'Stopping…' : 'Stop'}
            </button>
            <p role="status">
              Capturing.{' '}
              <span className="muted">
                {device.emulator
                  ? 'Stop capture before closing the emulator, or it may come back without internet.'
                  : 'Stop capture before unplugging it, or its internet stops until you plug it in again.'}
              </span>
            </p>
          </div>
          <p className="muted">
            Android may say its Wi-Fi has limited connectivity while capturing: its connection check doesn’t
            trust Wirescry. Traffic still flows, and the warning clears soon after you stop.
          </p>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={device.capture.localAccess}
              disabled={disabled}
              onChange={(e) =>
                run({ command: 'androidSetLocalAccess', deviceId: id, allowed: e.target.checked })
              }
            />{' '}
            {LOCAL_ACCESS}
          </label>
          <SystemStoreSteps device={device} disabled={disabled} run={run} />
          <CertificateSteps
            device={device}
            certificate={certificate}
            disabled={disabled}
            run={run}
            CopyButton={CopyButton}
          />
          <RefusedSummary
            refused={device.refused}
            trusted={device.certificate?.trusted}
            systemStore={device.systemStore}
          />
        </>
      ) : device.unsupported ? null : confirmWireless ? (
        <div className="callout warn" role="alert">
          <p>
            This device is connected over Wi-Fi. Wireless debugging turns itself off when the device sleeps or
            changes network, and Android’s Wi-Fi settings don’t show this proxy, so the device could be left
            without internet until you connect it here again, or run{' '}
            <code>adb shell settings put global http_proxy :0</code>. Capture anyway?
          </p>
          <button type="button" disabled={disabled} onClick={() => capture({ wireless: true })}>
            Capture over Wi-Fi
          </button>{' '}
          <button type="button" className="secondary" onClick={() => setConfirmWireless(false)}>
            Cancel
          </button>
        </div>
      ) : confirm ? (
        <div className="callout warn" role="alert">
          <p>
            This device already uses the proxy {confirm}, set by you or another tool. Replace it while
            capturing? Wirescry puts it back when you stop.
          </p>
          <button type="button" disabled={disabled} onClick={() => capture({ replaceProxy: confirm })}>
            Replace and capture
          </button>{' '}
          <button type="button" className="secondary" onClick={() => setConfirm(undefined)}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="step-row">
          <button type="button" disabled={disabled} onClick={() => capture({ wireless: false })}>
            {device.busy === 'capturing' ? 'Capturing…' : 'Capture'}
          </button>
          <span className="muted">Other apps on the device may stop working until you stop capturing.</span>
        </div>
      )}
      {!device.capture && <SystemStoreSteps device={device} disabled={disabled} run={run} />}
      {(error ?? device.note) && (
        <p className={error ? 'note error' : 'muted'} role={error ? 'alert' : undefined}>
          {error ?? device.note}
        </p>
      )}
    </div>
  );
}

/**
 * Android devices over the user's ADB server: listed, captured and put back. Absent when Android
 * setup is turned off (androidSetup: false in settings.json).
 */
export function AndroidSection({
  status,
  connected = true,
  send,
  CopyButton,
  onShowTraffic,
}: Props): React.JSX.Element | null {
  const { android } = status;
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);
  if (!android) return null;
  const checkAgain = (): void => {
    setError(undefined);
    setChecking(true);
    send?.({ command: 'androidRefresh' })
      .catch((e: Error) => setError(e.message))
      .finally(() => setChecking(false));
  };
  return (
    <section>
      <h2>Android</h2>
      {android.state === 'starting' && <p className="muted">Looking for the ADB server…</p>}
      {android.state === 'no-server' && (
        <p className="muted">
          No ADB server is running. Wirescry finds the one Android Studio starts, or can start one with your
          adb.
        </p>
      )}
      {(android.state === 'no-adb' || android.state === 'failed') && (
        <p className="note" role="status">
          {android.error}
        </p>
      )}
      {android.state === 'ready' && android.devices.length === 0 && (
        <p className="muted">
          No devices. Plug in a phone with USB debugging on, or start an emulator in Android Studio.
        </p>
      )}
      {android.state === 'ready' && android.devices.length > 0 && (
        <ul className="device-list" aria-label="Android devices">
          {android.devices.map((device) => {
            const note = device.unsupported ?? device.error ?? stateNote(device);
            return (
              <li key={device.serial}>
                <span className="device-name">{device.label}</span>{' '}
                <span className="muted">
                  {[
                    device.emulator ? 'Emulator' : device.wireless ? 'Device over Wi-Fi' : 'Device',
                    device.apiLevel !== undefined ? `API ${device.apiLevel}` : undefined,
                    device.serial,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {note && <div className="muted">{note}</div>}
                {send && (
                  <DeviceActions
                    device={device}
                    certificate={status.certificate}
                    connected={connected}
                    send={send}
                    CopyButton={CopyButton}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {onShowTraffic && android.state === 'ready' && android.devices.some((d) => d.capture) && (
        <p className="device-refused">
          <button type="button" className="link" onClick={() => onShowTraffic(HIDE_ANDROID_SYSTEM_QUERY)}>
            Hide Android’s background traffic in Traffic
          </button>{' '}
          <span className="muted">
            Adds to the Traffic search: the connectivity check, Play services and Chrome’s background
            requests. It goes by host and address, so it hides them from this computer’s traffic too.
          </span>
        </p>
      )}
      {android.notConnected?.map((d) => (
        <div key={d.id}>
          {d.emulator ? (
            <p className="note" role="status">
              <span className="device-name">{d.label}</span>{' '}
              {d.capturing
                ? 'closed while capturing. Start it again while Wirescry is running and capture carries on.'
                : 'was left set up last time and isn’t running. Start it while Wirescry is running, then Resume or Restore.'}{' '}
              Until then it has no internet.
            </p>
          ) : (
            <p className="note" role="status">
              <span className="device-name">{d.label}</span>{' '}
              {d.capturing
                ? 'was disconnected while capturing. Connect it again and capture carries on.'
                : 'was left set up last time and isn’t connected. Connect it here, then Resume or Restore.'}{' '}
              Until then it has no internet, unless you run{' '}
              <code>adb shell settings put global http_proxy :0</code> with only that device connected.
            </p>
          )}
          {!d.capturing && send && (
            <p>
              <button
                type="button"
                className="secondary"
                disabled={!connected}
                aria-label={`Forget ${d.label}`}
                onClick={() =>
                  send({ command: 'androidForget', deviceId: d.id }).catch((e: Error) => setError(e.message))
                }
              >
                Forget
              </button>{' '}
              <span className="muted">
                If it’s gone for good. If it turns up again still pointing at Wirescry, Setup offers Clear
                proxy for it.
              </span>
            </p>
          )}
        </div>
      ))}
      {send && android.state !== 'starting' && (
        <p>
          <button
            type="button"
            className={android.state === 'no-server' ? undefined : 'secondary'}
            onClick={checkAgain}
            disabled={!connected || checking}
          >
            {checking
              ? android.state === 'no-server'
                ? 'Starting…'
                : 'Checking…'
              : android.state === 'no-server'
                ? 'Start the ADB server'
                : 'Check again'}
          </button>
        </p>
      )}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
      <details className="coverage">
        <summary>How it works</summary>
        <p>
          Capture sends the device’s HTTP and HTTPS traffic through Wirescry, and Stop puts the device back as
          it was. HTTPS stays unreadable until the device trusts Wirescry’s certificate: the steps show while
          capturing. Wirescry uses the ADB server Android Studio uses; it starts one with your adb only when
          you ask, or to put back a device it left set up. If a device is left without internet, run{' '}
          <code>adb shell settings put global http_proxy :0</code>.
        </p>
      </details>
    </section>
  );
}
