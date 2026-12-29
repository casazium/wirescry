# Releasing Wirescry

Releases are built by [`.github/workflows/release.yml`](../.github/workflows/release.yml) and published to the public [casazium/wirescry-releases](https://github.com/casazium/wirescry-releases) repo, which the app's updater reads. The source is public at [casazium/wirescry](https://github.com/casazium/wirescry); Pro's stays private.

## Cutting a release

1. Bump `version` in `package.json` (for example `0.2.0`) and merge it to `main`. The updater compares versions, so every release needs a higher one.
2. Tag the merge commit and push the tag:

   ```bash
   git tag v0.2.0
   ```

   ```bash
   git push origin v0.2.0
   ```

3. The workflow builds on macOS, Windows and Linux (x64 and arm64, each on its own runner) with Pro included (from `wirescry-pro`'s `main`), signs what it has secrets for, and uploads everything to a **draft** release in `casazium/wirescry-releases`. The tag must match `package.json`, and Pro must be reachable, or the build stops.
4. Write the release notes in the draft, using the headings below.
5. Download the installers from the draft and do [the hands-on check](#hands-on-check) on each system. When they pass, click **Publish release** on GitHub. Only published releases reach users.

Pull requests that change packaging build Linux only; manual runs (**Actions → Release → Run workflow**) build all three. Neither publishes; they keep the installers as workflow artifacts for 3 days. Pull requests always build the free app, so a workflow change in a pull request can't read Pro. A manual run includes Pro, and can build in a different Pro branch or commit (**Pro branch, tag or commit**); its artifacts then contain that Pro, as bytecode.

## Hands-on check

CI starts each app and checks Pro loads, and on Windows installs the setup first, but it can't see windows or click buttons. Two 0.1.0 bugs got past it: the Windows setup installed no `Wirescry.exe` on ARM PCs, and **Open PowerShell** / **Open Command Prompt** showed no window. Both showed up in the first minute of using the app by hand. So before publishing, on **macOS, Windows and Linux** (a VM is fine; Parallels on an Apple silicon Mac is Windows on ARM):

- [ ] Install from the draft's installer, over the previous release if one is installed (that's the upgrade customers get). The app starts from its normal shortcut or launcher.
- [ ] The header says **Proxy on 127.0.0.1:8000**.
- [ ] **Setup:** every **Open …** terminal button opens a window. In each, `curl -s https://example.com` (`curl.exe` on Windows) appears in **Traffic**.
- [ ] **Setup:** the browser launch opens a browser, and an HTTPS page loads without a certificate warning and appears in **Traffic**.
- [ ] Click that page's HTML response, then a script or stylesheet: each opens in **Formatted** view, and **Traffic** keeps its requests. (Up to 0.1.3, opening a compressed or HTML body crashed the backend and emptied the list.)
- [ ] Right-click in a text field shows **Cut**, **Copy**, **Paste**.
- [ ] With Docker running (Docker Desktop with Linux containers on macOS and Windows): in a terminal opened from **Setup**, `docker run --rm busybox echo ok` prints `ok` and finishes. On Windows, the update installs while Docker setup is on (Wirescry runs `wirescry-docker-pipe.exe` from its install folder).
- [ ] On Windows: no Windows Security (firewall) prompt at the first start (on a clean machine, or after removing Wirescry's entries under Windows Defender Firewall → Allowed apps), and the proxy listens on loopback only: in PowerShell, `Get-NetTCPConnection -State Listen -OwningProcess (Get-Process Wirescry).Id | Select LocalAddress, LocalPort` lists only `127.0.0.1` and `::1`.
- [ ] **Check for Updates…** says up to date (or offers the right version).
- [ ] With a Pro license: a mock rule changes the response, and the License tab says Active after quitting and reopening.

Write down anything odd, even if it's small, and fix it before publishing if it would confuse a first-time user.

## Release notes

Write each release's notes in the draft release on `casazium/wirescry-releases`, grouped under these headings, in this order, leaving out any that are empty. The Casazium website's release summary reads them, so keep the headings exactly as written:

```markdown
### Added

### Changed

### Fixed

### Removed

### Deprecated

### Security
```

One line per change, written for users: what they can now do or what was wrong, not how it was done. Mark Pro-only changes with **(Pro)** at the start of the line.

End every release's notes with its source, replacing `vX.Y.Z` with the tag. The "Source code" files GitHub adds to each release are of `casazium/wirescry-releases` (only a README), not of Wirescry, and can't be removed, so this points people at the source the release was built from, as the AGPL expects:

```markdown
### Source code

The open-source Wirescry app (AGPL-3.0) as built for this release: [vX.Y.Z source (zip)](https://github.com/casazium/wirescry/archive/refs/tags/vX.Y.Z.zip), [tar.gz](https://github.com/casazium/wirescry/archive/refs/tags/vX.Y.Z.tar.gz), or [browse it on GitHub](https://github.com/casazium/wirescry/tree/vX.Y.Z). The "Source code" files GitHub lists below are of this downloads page, not of Wirescry. Wirescry Pro, built into the app, is not open source.
```

## Secrets and variables

Set these in **casazium/wirescry → Settings → Secrets and variables → Actions**. Each platform signs only when all of its values are set; otherwise it builds unsigned and the run shows a warning.

### Publishing

| Secret           | What                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELEASES_TOKEN` | Fine-grained GitHub token with **Contents: read and write** on `casazium/wirescry-releases` only. Used to upload releases; never built into the app. |

### macOS signing and notarization

Needs an [Apple Developer Program](https://developer.apple.com/programs/) membership.

| Secret             | What                                                                                                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CSC_LINK`         | Your **Developer ID Application** certificate exported from Keychain as a `.p12`, base64-encoded: `base64 -i cert.p12 \| pbcopy`                                                                                                                |
| `CSC_KEY_PASSWORD` | The password you set when exporting the `.p12`                                                                                                                                                                                                  |
| `APPLE_API_KEY_P8` | Contents of an App Store Connect **Team** API key (`.p8` file), Developer role. Users and Access → Integrations → Team Keys. An Individual key won't work: electron-builder always sends an issuer ID, which Apple rejects for Individual keys. |
| `APPLE_API_KEY_ID` | That key's Key ID                                                                                                                                                                                                                               |
| `APPLE_API_ISSUER` | The Issuer ID shown above the Team Keys list                                                                                                                                                                                                    |

Notarization runs only when the app is also signed. When it does, the `.dmg` is also signed, notarized and stapled (`scripts/notarize-dmg.cjs`), so the disk image itself passes Gatekeeper; otherwise the `.dmg` is left unsigned. This needs the release workflow, which sets `CSC_NAME`: a local build signed from `CSC_LINK` leaves the `.dmg` unsigned, with a warning.

### Windows signing (Azure Artifact Signing)

Needs a paid Azure subscription and an [Artifact Signing](https://learn.microsoft.com/en-us/azure/trusted-signing/) account with a validated identity and a certificate profile. Create an app registration and give it the **Artifact Signing Certificate Profile Signer** role on the account.

| Secret                | What                                          |
| --------------------- | --------------------------------------------- |
| `AZURE_TENANT_ID`     | Directory (tenant) ID of the app registration |
| `AZURE_CLIENT_ID`     | Application (client) ID                       |
| `AZURE_CLIENT_SECRET` | A client secret for the app registration      |

| Variable (not secret)     | What                                                                            |
| ------------------------- | ------------------------------------------------------------------------------- |
| `AZURE_SIGNING_ENDPOINT`  | The account's region endpoint, for example `https://eus.codesigning.azure.net/` |
| `AZURE_SIGNING_ACCOUNT`   | Artifact Signing account name                                                   |
| `AZURE_SIGNING_PROFILE`   | Certificate profile name                                                        |
| `AZURE_SIGNING_PUBLISHER` | The publisher name on the certificate, exactly as validated                     |

Releases use the `casazium-public` profile, validated as **Casazium**. The Basic plan allows one Public Trust profile, so changing identity means deleting that profile and creating another, then updating `AZURE_SIGNING_PROFILE` and `AZURE_SIGNING_PUBLISHER`.

New Windows releases show a SmartScreen warning until they build reputation. No certificate type avoids this since 2024; signing every release with the same identity is what builds it.

### Linux

Nothing to set. AppImage and `.deb` builds aren't signed.

### Pro

The workflow reads the private `casazium/wirescry-pro` repo through the org's **wirescry-ci** GitHub App (the one Pro's own CI uses), with a read-only token that expires within the hour. Tag builds stop if these aren't set; manual runs build the free app without them. Every platform builds the same Pro commit, picked once at the start of the run and shown in the run's summary.

| Name                 | Kind     | What                                         |
| -------------------- | -------- | -------------------------------------------- |
| `CI_APP_ID`          | Variable | The app's App ID                             |
| `CI_APP_PRIVATE_KEY` | Secret   | A private key (`.pem`) generated for the app |

The app must also be installed on `casazium/wirescry-pro`, with **Contents: read-only**: org **Settings → GitHub Apps → wirescry-ci → Configure → Repository access**.

Anyone who can push a branch to this repo and start a manual run could change the workflow on that branch to read Pro. While only the owner can push, that's fine. Before adding collaborators, move `CI_APP_PRIVATE_KEY` into a GitHub **Environment** (for example `release`) that only `main` and `v*` tags can use, and add `environment: release` to the workflow's `pro` job.

## How updates work

- The app checks `casazium/wirescry-releases` 30 seconds after launch and every 6 hours, downloads a newer version in the background, and asks to restart when it's ready. Otherwise it installs on the next quit. **Check for Updates…** (app menu on macOS, Help on Windows and Linux) checks on demand.
- Update files come over HTTPS from GitHub and are verified by SHA-512. On macOS the update must be signed by the same Developer ID as the running app, so **unsigned builds can't update themselves**. On Windows, signed builds check the installer is signed by one of the identities in `electron-builder.cjs` (`windowsPublishers`): Casazium, which signs releases after 0.1.62, and Robert Casazza, which signed the earlier ones. Both are pinned by name, organization and country. Before signing as anyone else, ship a release that lists the new certificate's exact subject first; otherwise installed copies refuse the first update signed with it.
- Updates are off in development, for `.deb` installs (reinstall instead), and when `WIRESCRY_DISABLE_UPDATES` is set.
- Update checks and errors are written to the log (**Help → Show Log File**).

## Building locally

```bash
node scripts/build-java-agent.mjs
npm run package
```

The first line builds the Java agent (it needs a JDK 17 or later). The release workflow builds it once, on Linux, and every platform ships those jars.

Builds unsigned installers for the current platform into `release/<version>/`. To skip looking for a signing certificate in your keychain on macOS, set `CSC_IDENTITY_AUTO_DISCOVERY=false`.

## How Pro is built in

Pro's frontend is bundled like the rest of the UI. Its backend, where licenses are checked, ships as V8 bytecode rather than JavaScript:

1. With `WIRESCRY_PRO_DIR` set, `electron-vite build` puts all of Pro's backend code in one file, `out/main/chunks/pro-<hash>.js`, and fails if any of it lands anywhere else (see `electron.vite.config.ts`).
2. [`scripts/pro-bytecode/compile.mjs`](../scripts/pro-bytecode/compile.mjs) `--arch <list>` minifies that file (renaming Pro's own variables and functions), rewrites arrow functions and class fields, and compiles it to `pro-<hash>.<arch>.jsc` with Electron for each CPU type, then replaces the JavaScript with a small loader that picks the file for the machine it runs on. Bytecode only loads on the CPU type and Electron version that made it, so the other architecture runs emulated: Rosetta on Apple silicon makes x64, and Windows on Arm makes x64 (which is why Windows builds on `windows-11-arm`). x64 machines can't make arm64, and Linux can't emulate the other CPU at all, so Linux builds on an x64 and an arm64 runner.
3. `electron-builder.cjs` refuses to package Pro's JavaScript, or a build missing an architecture's bytecode. With `WIRESCRY_REQUIRE_PRO=1`, as on tags, it also refuses a build without Pro.
4. [`scripts/self-test-packaged.mjs`](../scripts/self-test-packaged.mjs) starts each packaged app with `--wirescry-self-test`, which runs the backend without a window, and fails unless Pro loaded and started. (Without a license Pro still starts; it locks its features itself.) It also fails a development build (`import.meta.env.DEV`), which would run Pro without a license. On a tag this runs after the upload to the draft release, so if it fails, delete the draft.
5. Before packaging, `npm run smoke` drives the built app (in `out/`, with Pro) end to end on each runner ([`e2e/smoke.test.ts`](../e2e/smoke.test.ts)): it captures traffic, opens a gzip and an HTML body, kills the backend, and checks the list, the restart notice and the Pro tab survive. It can't run the packaged app: Playwright attaches with `--inspect`, which the packaged app's fuses turn off. Run it locally with `npm run build && npm run smoke`. It also compiles a small stand-in for Pro to bytecode and loads it ([`e2e/pro-bytecode.test.ts`](../e2e/pro-bytecode.test.ts)), so a pull request that updates Electron fails if bytecode stops loading.

If an installed copy can't load the bytecode, Pro turns off, the app runs as the free version, and the reason goes to the log. Step 4 is there so that never reaches a release unnoticed.

The compiler and the app's backend start with the same V8 flags, from `src/shared/backend-v8-flags.json` and `src/shared/bytecode-v8-flags.json`. The second file is for flags only Electron's V8 knows, as plain Node, which runs the tests with the first, refuses to start with them. `--no-code-cache-source-hash-sha256` is there because V8 in Electron 45.6.1 and later checks a hash of the source, which the app doesn't have, where it used to check only its length.

The compiler runs Electron without `NODE_OPTIONS` or `ELECTRON_*` variables: V8 flags passed that way would be baked into the bytecode, and the packaged app, which ignores `NODE_OPTIONS`, would then reject it.

Pro's errors in a release build point at `pro-<hash>.<arch>.jsc` with no useful line numbers, and the readable, minified copy isn't kept. To trace one, rebuild the same app and Pro commits locally.

To build a Pro package locally (Apple silicon shown):

```bash
WIRESCRY_PRO_DIR=../wirescry-pro npm run build
```

```bash
node scripts/pro-bytecode/compile.mjs --arch arm64,x64
```

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dir
```

Bytecode makes Pro much harder to read or patch, not impossible: V8 bytecode can be decompiled, and anyone who can change the app's code (any Linux install, or a re-signed macOS or Windows copy) can interfere with what Pro calls. The license check doesn't depend on secrecy, since keys are verified against a public key, but treat bytecode as a deterrent, not a lock.

**Release date.** Each build carries the date it was released, which Pro compares with a lapsed subscription's end (its perpetual fallback; see `wirescry-pro`'s `docs/PRICING.md`). The release workflow sets `WIRESCRY_RELEASE_DATE` to the later of the app's and Pro's commit dates, so rebuilding a tag gives the same date and a Pro-only change still counts as new. Other builds use the time of the build.

**License server settings.** A release with Pro needs `wirescry-pro`'s `src/backend/license-config.ts` filled in (server URL, product UUID, public key). Without them, Pro refuses to start in a release build, and the packaged-app check fails.

## What else release builds do

- **Electron fuses** (`electronFuses` in `electron-builder.cjs`): the app can't be run as plain Node, ignores `NODE_OPTIONS` and `--inspect`, loads its code only from `app.asar`, and on macOS and Windows checks `app.asar` against a hash built into the signed executable before loading it.
- **License notices**: `npm run build` runs [`scripts/third-party-notices.mjs`](../scripts/third-party-notices.mjs), which writes the licenses of every npm package in the app to `out/licenses/THIRD_PARTY_NOTICES.txt`. It ships in the app's resources folder, under `licenses/`, with Electron's and Chromium's licenses on macOS (Windows and Linux builds have those in the install folder already). Packaging stops if the notices are missing or older than the build.
