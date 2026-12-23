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
 * Chrome needs more. Since version 115 or so it has its own list of roots, and from Android takes
 * only the certificates the user installed, never the system store's (Chromium's
 * net/cert/internal/trust_store_android.cc and X509Util.getUserAddedRoots). So each Android user's
 * store of those (/data/misc/user/N/cacerts-added) gets a link to the certificate in the system
 * store: after a reboot, or once it's taken out, the link leads nowhere and Android skips it.
 * Measured December 23, 2026: Chrome 133 (API 36) and 145 (API 37) refuse the certificate without
 * the link and trust it with it; Chrome 109 (API 33) trusts it either way.
 *
 * Measured on Google APIs emulators, API 33, 36 and 37 (android-system-store-design.md):
 * - AOSP's su lets the shell user run `su 0 …` on these images, so adbd isn't restarted (adb root
 *   would, dropping the capture tunnel). Google Play images have no su: not offered there.
 * - toybox has chcon (without --reference); the store's label is read with ls -Z. nsenter only
 *   from Android 10 or so (API 28 has none), and API 28's awk crashes on arrays and regexes: the
 *   scripts use sed, grep and the shell's own read instead.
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
/**
 * The number that ends the link's name, <hash>.77 (Android's code expects a number there). Android
 * looks a certificate up by its hash from .0 on and stops at the first gap, so a link this far out
 * never stands in the way of the user installing the same certificate from Settings; Chrome and
 * Settings list the whole folder, and find it.
 */
const LINK = 77;

const PEM = /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/;
const HASH = /^[0-9a-f]{8}$/;
/** Ends the certificate in the script: never a line of a PEM (base64 has no underscore). */
const END = 'WIRESCRY_CERTIFICATE_END';

/**
 * Whether the mounts on top at the store, in a namespace (a /proc/<pid> folder), are Wirescry's: of
 * the mounts there, those nothing is mounted on (mountinfo's second field is the mount a mount is
 * on). Line order isn't enough: on Android 13 mounts that spread from another namespace can be
 * listed in any order, and on Android 9 one stacked on a spread mount shows twice. All of them
 * must be Wirescry's. A process gone meanwhile has none.
 */
const TOP = `top() {
  m=$(cat "$1/mountinfo" 2>/dev/null) || return 1
  mounts=" "; under=" "; w=0; o=0
  while read -r id parent dev root at rest; do
    [ "$at" = "$C" ] || continue
    mounts="$mounts$id:$root "; under="$under$parent "
  done <<WIRESCRY_MOUNTS_END
$m
WIRESCRY_MOUNTS_END
  set -f
  for e in $mounts; do
    case "$under" in *" \${e%%:*} "*) continue;; esac
    case "\${e#*:}" in */wirescry-cacerts|*/wirescry-cacerts//deleted) w=1;; *) o=1;; esac
  done
  set +f
  [ $w = 1 ] && [ $o = 0 ]
}
`;

/**
 * Shared by every script: which store this Android reads, and whether a namespace (a
 * /proc/<pid> folder) shows Wirescry's folder there. A mount of a deleted folder counts, so
 * removal can take it away.
 */
const COMMON = `set -u
if [ -d /apex/com.android.conscrypt/cacerts ]; then C=/apex/com.android.conscrypt/cacerts; else C=/system/etc/security/cacerts; fi
ours() { grep -q -E "^[0-9]+ [0-9]+ [0-9:]+ [^ ]*/wirescry-cacerts(//deleted)? $C " "$1/mountinfo" 2>/dev/null; }
${TOP}# A certificate's file name in the store, and nothing else (no path): what Wirescry reads back.
named() { echo "$1" | grep -q -x -E '[0-9a-f]{8}[.][0-9]+'; }
# Every process with its mount namespace, init's first, as /proc/N:mnt:[id]. One ls for all of
# them: a readlink each would take seconds on a busy emulator. The loops skip namespaces seen.
spaces() { ls -l /proc/[0-9]*/ns/mnt 2>/dev/null | sed -n 's|^.* \\(/proc/[0-9]*\\)/ns/mnt -> \\(mnt:\\[[0-9]*\\]\\)$|\\1:\\2|p'; }
I=$(readlink /proc/1/ns/mnt)
Z=$(pidof zygote64 zygote | cut -d' ' -f1)
[ -n "$Z" ] || { echo "error: no zygote"; exit 0; }
`;

/**
 * For Chrome: the links in each Android user's own certificates, and telling running apps. Apps may
 * follow a link there only if it has the label of a file of /system's (measured: with the folder's
 * own label, or the store's, SELinux refuses). Chrome reads them again when Android says the trust
 * store changed, and not before. `am` mustn't read the rest of the script on stdin. Nor may it hold
 * the script up: just after a start, when Wirescry adds the certificate again, Android can take many
 * seconds to answer it (measured, API 33). So it goes on by itself after two.
 */
const USERS = `unlink_users() {
  for l in /data/misc/user/[0-9]*/cacerts-added/*.${LINK}; do
    case "$(readlink "$l")" in */cacerts/*) rm -f "$l";; esac
  done
}
link_users() {
  for u in /data/misc/user/[0-9]*; do
    [ -d "$u" ] || continue
    d="$u/cacerts-added"; l="$d/\${1%.*}.${LINK}"
    [ -d "$d" ] || { mkdir -m 755 "$d" && chown system:system "$d"; } || return 1
    ln -s "$C/$1" "$l" && chown -h system:system "$l" && chcon -h u:object_r:system_file:s0 "$l" || return 1
  done
}
tell_apps() {
  t=""; if command -v timeout >/dev/null; then t="timeout 60"; fi
  # Before Android 8 this news had another name (AOSP's KeyChain.java).
  if [ "$(getprop ro.build.version.sdk)" -lt 26 ]; then c=android.security.STORAGE_CHANGED; else c=android.security.action.TRUST_STORE_CHANGED; fi
  $t am broadcast -a $c </dev/null >/dev/null 2>&1 &
  k=0
  while [ $k -lt 20 ] && kill -0 $! 2>/dev/null; do k=$((k+1)); sleep 0.1; done
}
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
 * Mounts over the store in init's namespace first: where apps follow init's mounts (Android 9,
 * and 13), that alone reaches them. Then in every namespace that doesn't show it yet, with nsenter
 * (Android 14+ needs one in each).
 */
const MOUNT = `m=0; a=0; f=0; n=0
# Init's namespace first: zygote's and the apps' may follow it. A second pass for namespaces new
# since: an app zygote forked during the first, before zygote had the mount, gets it then.
seen=" "
for pass in 1 2; do for e in $(spaces); do
  d=\${e%%:*}; ns=\${e#*:}
  case "$seen" in *" $ns "*) continue;; esac
  seen="$seen$ns "
  if ours $d; then a=$((a+1)); continue; fi
  if [ "$ns" = "$I" ]; then
    mount --bind ${FOLDER} $C 2>/dev/null && m=$((m+1)) || f=$((f+1))
  elif command -v nsenter >/dev/null; then
    nsenter --mount=$d/ns/mnt -- mount --bind ${FOLDER} $C 2>/dev/null && m=$((m+1)) || f=$((f+1))
  else
    n=$((n+1))
  fi
done; done
if ours /proc/$Z; then
  unlink_users
  if link_users "$w" 2>/dev/null; then l=yes; else l=no; fi
  tell_apps
  if [ $l = yes ]; then echo "done mounted=$m already=$a failed=$f unreached=$n"
  else echo "error: it's there, but Chrome won't trust it: can't link it into the user's certificates"; fi
elif [ $n -gt 0 ]; then echo "error: this Android has no nsenter, and its apps don't follow init's mounts"
else echo "error: zygote doesn't show it (mounted $m, failed $f)"; fi
`;

/** Adds `pem`, named `hash`.N, replacing the certificate Wirescry added before, then mounts. */
function addScript(pem: string, hash: string): string {
  return `${COMMON}${USERS}L=$(ls -dZ $C | cut -d' ' -f1)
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
w=${hash}.$n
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
 * Takes the links for Chrome away, and unmounts Wirescry's folder wherever it shows. Only Wirescry's: where another tool's mount is on
 * top of it, that namespace is left as it is, and the removal fails saying so.
 */
const REMOVE = `${COMMON}${USERS}unlink_users
u=0; f=0; b=0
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
    if [ "$ns" = "$I" ]; then umount $C 2>/dev/null; elif command -v nsenter >/dev/null; then nsenter --mount=$d/ns/mnt -- umount $C 2>/dev/null; else false; fi && u=$((u+1)) || { f=$((f+1)); break; }
  done
done; done
tell_apps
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
export const scripts = { state: STATE, remove: REMOVE, add: addScript, top: TOP, users: USERS };
