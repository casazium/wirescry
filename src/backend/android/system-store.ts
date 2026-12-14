/**
 * Wirescry's certificate in the system store of an emulator that allows root (Google APIs and
 * AOSP images), so apps that trust only system certificates (most Play apps) can be captured.
 *
 * Android reads system certificates from /apex/com.android.conscrypt/cacerts on Android 14+
 * (the Conscrypt module, source.android.com/docs/core/ota/modular-system/conscrypt), and from
 * /system/etc/security/cacerts before. Both are read-only, so Wirescry keeps a copy of the
 * store with its certificate added, in a folder of its own, and bind-mounts that over the store
 * in every mount namespace but init's: zygote's (apps started later inherit it) and each running
 * app's. A reboot undoes it.
 *
 * Measured on Google APIs emulators, API 33, 36 and 37 (android-system-store-design.md):
 * - AOSP's su lets the shell user run `su 0 …` on these images, so adbd isn't restarted (adb root
 *   would, dropping the capture tunnel). Google Play images have no su: not offered there.
 * - toybox has nsenter, chcon (without --reference) and awk; the store's label is read with ls -Z.
 * - On 36 and 37 each namespace needs its own mount; on 33 one in zygote's reaches the apps.
 * - An app already running sees the change at once. After removal it keeps trusting the
 *   certificate (cached) until it restarts.
 * - The folder must never be deleted while mounted: every mount would then show an empty store.
 *   So it is updated in place.
 *
 * Commands go to the device with no shell syntax (adb-client), so each script goes to `su 0 sh`
 * on stdin: fixed text, with only a checked certificate and its file name put in.
 */
import type { ShellResult } from './adb-client';
import { subjectHashOld } from './subject-hash';
import { cleanText } from './text';

export interface SystemStoreIo {
  shell(serial: string, command: string, input?: Buffer): Promise<ShellResult>;
}

export class SystemStoreError extends Error {}

/** Whether the device's system store has Wirescry's certificate: this one, an older one, or none. */
export type SystemStoreState = 'on' | 'old' | 'off';

/** Wirescry's folder on the device, and the file naming the certificate it added. */
export const FOLDER = '/data/local/tmp/wirescry-cacerts';
const OWNED = '/data/local/tmp/wirescry-cacerts.owned';
const ROOT = 'su 0 sh';

const PEM = /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/;
const HASH = /^[0-9a-f]{8}$/;
/** Ends the certificate in the script: never a line of a PEM (base64 has no underscore). */
const END = 'WIRESCRY_CERTIFICATE_END';

/**
 * Shared by every script: which store this Android reads, and whether a namespace (a
 * /proc/<pid> folder) shows Wirescry's folder there. A mount of a deleted folder counts, so
 * removal can take it away.
 */
const COMMON = `set -u
if [ -d /apex/com.android.conscrypt/cacerts ]; then C=/apex/com.android.conscrypt/cacerts; else C=/system/etc/security/cacerts; fi
ours() { grep -q -E "^[0-9]+ [0-9]+ [0-9:]+ [^ ]*/wirescry-cacerts(//deleted)? $C " "$1/mountinfo" 2>/dev/null; }
# Whether the mount on top there is Wirescry's: of the mounts there, the one no other is mounted
# on (mountinfo's second field is the mount it's on). Line order isn't enough: on Android 13
# mounts that spread from another namespace can be listed in any order.
top() { awk -v c="$C" '$5 == c { root[$1] = $4; under[$2] = 1 } END { for (m in root) if (!(m in under)) print root[m] }' "$1/mountinfo" 2>/dev/null | grep -q -x -E '[^ ]*/wirescry-cacerts(//deleted)?'; }
# A certificate's file name in the store, and nothing else (no path): what Wirescry reads back.
named() { echo "$1" | grep -q -x -E '[0-9a-f]{8}[.][0-9]+'; }
# One process in each mount namespace, init's first, as /proc/N:mnt:[id]. One ls for all of them:
# a readlink each would take seconds on a busy emulator.
spaces() { ls -l /proc/[0-9]*/ns/mnt 2>/dev/null | awk '$NF ~ /^mnt:/ && !s[$NF]++ { p = $(NF-2); sub("/ns/mnt$", "", p); print p ":" $NF }'; }
I=$(readlink /proc/1/ns/mnt)
Z=$(pidof zygote64 zygote | cut -d' ' -f1)
[ -n "$Z" ] || { echo "error: no zygote"; exit 0; }
`;

/** What the device has: whether zygote shows Wirescry's folder, and the certificate in it. */
const STATE = `${COMMON}if ours /proc/$Z; then echo "mounted yes"; else echo "mounted no"; fi
if [ -f ${OWNED} ]; then
  f=$(cat ${OWNED})
  if named "$f" && [ -f "${FOLDER}/$f" ]; then echo "certificate"; cat "${FOLDER}/$f"; fi
fi
# A record that names nothing (an add that stopped partway) mustn't fail the whole read.
exit 0
`;

/**
 * Mounts over the store, in every namespace but init's that doesn't show it yet; in init's too
 * when zygote shares it (then the mount reaches the apps by itself).
 */
const MOUNT = `m=0; a=0; f=0
# Init's namespace first (on Android 13 zygote's follows it). A second pass for namespaces new
# since: an app zygote forked during the first, before zygote had the mount, gets it then.
seen=" "
for pass in 1 2; do for e in $(spaces); do
  d=\${e%%:*}; ns=\${e#*:}
  case "$seen" in *" $ns "*) continue;; esac
  seen="$seen$ns "
  if ours $d; then a=$((a+1)); continue; fi
  if [ "$ns" = "$I" ]; then
    [ "$(readlink /proc/$Z/ns/mnt)" = "$I" ] || continue
    mount --bind ${FOLDER} $C 2>/dev/null && m=$((m+1)) || f=$((f+1))
  else
    command -v nsenter >/dev/null || { echo "error: no nsenter"; exit 0; }
    nsenter --mount=$d/ns/mnt -- mount --bind ${FOLDER} $C 2>/dev/null && m=$((m+1)) || f=$((f+1))
  fi
done; done
if ours /proc/$Z; then echo "done mounted=$m already=$a failed=$f"; else echo "error: zygote doesn't show it (mounted $m, failed $f)"; fi
`;

/** Adds `pem`, named `hash`.N, replacing the certificate Wirescry added before, then mounts. */
function addScript(pem: string, hash: string): string {
  return `${COMMON}L=$(ls -dZ $C | cut -d' ' -f1)
case "$L" in u:object_r:*) ;; *) echo "error: can't read the store's label"; exit 0;; esac
[ -d ${FOLDER} ] || mkdir -m 755 ${FOLDER} || { echo "error: can't make ${FOLDER}"; exit 0; }
# The store's own certificates, unless this namespace shows Wirescry's folder already (zygote
# shares init's): never delete the folder, or remove from it what the store still has.
if ! ours /proc/self; then
  for f in ${FOLDER}/*; do
    [ -e "$f" ] || continue
    [ -e "$C/\${f##*/}" ] || rm -f "${FOLDER}/\${f##*/}"
  done
  # Only what's new or changed: apps may be reading these files through a mount right now.
  for f in $C/*; do
    cmp -s "$f" "${FOLDER}/\${f##*/}" 2>/dev/null || cp "$f" ${FOLDER}/ || { echo "error: can't copy the store"; exit 0; }
  done
fi
if [ -f ${OWNED} ]; then
  for f in $(cat ${OWNED}); do
    if named "$f"; then rm -f "${FOLDER}/\${f:?}"; fi
  done
fi
# A certificate of the store with the same name hash keeps its file: Wirescry's takes the next.
n=0
while [ -e "${FOLDER}/${hash}.$n" ]; do n=$((n+1)); done
# Written under another name, then moved into place whole, with its owner, mode and label.
cat > ${FOLDER}/.wirescry-new <<'${END}'
${pem.replace(/\r/g, '').trimEnd()}
${END}
# Recorded first, so one that's in place is always one Wirescry replaces next time.
chown root:root ${FOLDER}/.wirescry-new && chmod 644 ${FOLDER}/.wirescry-new && chcon "$L" ${FOLDER}/.wirescry-new && echo ${hash}.$n > ${OWNED} && mv ${FOLDER}/.wirescry-new ${FOLDER}/${hash}.$n || { echo "error: can't put the certificate in place"; exit 0; }
chown root:root ${FOLDER} ${FOLDER}/* && chmod 755 ${FOLDER} && chmod 644 ${FOLDER}/* && chcon -R "$L" ${FOLDER} || { echo "error: can't set the folder's owner, mode or label"; exit 0; }
${MOUNT}`;
}

/**
 * Unmounts Wirescry's folder wherever it shows. Only Wirescry's: where another tool's mount is on
 * top of it, that namespace is left as it is, and the removal fails saying so.
 */
const REMOVE = `${COMMON}u=0; f=0; b=0
# A second pass for namespaces new since: an app zygote forked during the first pass, before
# zygote lost the mount, has it too.
seen=" "
for pass in 1 2; do for e in $(spaces); do
  d=\${e%%:*}; ns=\${e#*:}
  case "$seen" in *" $ns "*) continue;; esac
  seen="$seen$ns "
  k=0
  while ours $d && [ $k -lt 8 ]; do
    k=$((k+1))
    top $d || { b=$((b+1)); break; }
    if [ "$ns" = "$I" ]; then umount $C 2>/dev/null; else nsenter --mount=$d/ns/mnt -- umount $C 2>/dev/null; fi && u=$((u+1)) || { f=$((f+1)); break; }
  done
done; done
if ! ours /proc/$Z; then echo "done unmounted=$u failed=$f"
elif [ $b -gt 0 ]; then echo "error: another tool has mounted its own store over Wirescry's, so Wirescry left it. Restarting the emulator removes both"
else echo "error: zygote still shows it (unmounted $u, failed $f)"; fi
`;

/** The script's report: its last line, `done …` or `error: …`. */
function outcome(result: ShellResult, what: string): string {
  const lines = result.stdout.replace(/\r/g, '').trim().split('\n');
  const last = lines.at(-1) ?? '';
  if (last.startsWith('error: ')) throw new SystemStoreError(`${what}: ${cleanText(last.slice(7), 200)}.`);
  if (result.exitCode !== 0 || !last.startsWith('done ')) {
    throw new SystemStoreError(
      `${what}: ${cleanText(result.stderr, 200) ?? cleanText(last, 200) ?? `exit code ${result.exitCode}`}`,
    );
  }
  return last;
}

const samePem = (a: string, b: string): boolean =>
  a.replace(/\r/g, '').trim() === b.replace(/\r/g, '').trim();

export class SystemStore {
  constructor(private readonly options: { io: SystemStoreIo }) {}

  /**
   * Whether Wirescry can change this device's system store: su lets the shell user be root.
   * Only asked of emulators (a phone's su, if any, isn't Android's own).
   */
  async available(serial: string): Promise<boolean> {
    const result = await this.options.io.shell(serial, ROOT, Buffer.from('id -u\n'));
    return result.exitCode === 0 && result.stdout.trim() === '0';
  }

  /** Whether the store apps use has this certificate, another of Wirescry's, or none. */
  async state(serial: string, pem: string): Promise<SystemStoreState> {
    const result = await this.options.io.shell(serial, ROOT, Buffer.from(STATE));
    const text = result.stdout.replace(/\r/g, '');
    const error = /^error: (.*)$/m.exec(text);
    if (result.exitCode !== 0 || error || !/^mounted (yes|no)$/m.test(text))
      throw new SystemStoreError(
        `Couldn’t read the system store: ${cleanText(error?.[1] ?? result.stderr, 200) ?? `exit code ${result.exitCode}`}`,
      );
    if (!/^mounted yes$/m.test(text)) return 'off';
    const at = text.indexOf('\ncertificate\n');
    return at >= 0 && samePem(text.slice(at + '\ncertificate\n'.length), pem) ? 'on' : 'old';
  }

  /** Adds the certificate to the system store (replacing an older one of Wirescry's). */
  async add(serial: string, pem: string): Promise<void> {
    if (!PEM.test(pem)) throw new SystemStoreError('That isn’t a certificate Wirescry would add.');
    const hash = subjectHashOld(pem);
    if (!HASH.test(hash)) throw new SystemStoreError('That isn’t a certificate Wirescry would add.');
    const result = await this.options.io.shell(serial, ROOT, Buffer.from(addScript(pem, hash)));
    outcome(result, 'Couldn’t add the certificate to the system store');
  }

  /** Takes Wirescry's certificate out of the system store. Apps already running keep it until they restart. */
  async remove(serial: string): Promise<void> {
    const result = await this.options.io.shell(serial, ROOT, Buffer.from(REMOVE));
    outcome(result, 'Couldn’t remove the certificate from the system store');
  }
}

/** The scripts, for tests that run them in a real shell. */
export const scripts = { state: STATE, remove: REMOVE, add: addScript };
