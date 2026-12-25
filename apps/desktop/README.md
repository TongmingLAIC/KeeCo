# KeeCo desktop host (`@keeco/desktop`)

Electron host for KeeCo's local-first mode. The desktop app is a **host**, not a
second backend: it reuses the existing web client and API, runs the backend as a
separate official Node 24 process, and keeps the master key in the OS keychain.

```
Renderer (existing src/client build, same-origin loopback)
  │  window.keecoHost (preload, sandbox + contextIsolation)
Electron main (window, tray, permissions, process lifecycle, keychain)
  │  private line protocol over UDS/named pipe (0700 dir, 0600 nonce)
Managed Node 24 backend (same Cordis/Session/Run/domain code)
  │  SQLite owner + FsBlobStore + OS keychain key port
Data root (0700): keeco.sqlite3, artifacts/, templates/, plugins/, skills/, agents/, backups/, logs/, run/, vault/
```

## App downloads and updates (2026-10-20)

Use [client release publishing](../../docs/release-updates.md) to sync installers,
update feeds, release notes and mobile QR links. Mac DMG and direct PKG installs
use the same desktop app and update channel. Mac store builds use a separate
`macos.json` feed to open App Store or TestFlight after checking version and
build. Use `KEECO_UPDATE_CHANNEL=beta` for a TestFlight upload. The default
is stable for `mas` and beta for `mas-dev`.

Web and desktop users can choose an installer in the lower-left **应用程序** menu.
To enable downloads, set the optional `downloadPublisher` section in the API's YAML
configuration and restart the service. This example uses a reserved domain:

```yaml
downloadPublisher:
  origin: https://test.example.com
  channel: beta
  mobilePlatforms: [android, ios]
  androidApkPath: /downloads/mobile/android/v1.2.3-beta.1/KeeCo-1.2.3-beta.1-android.apk
  iosTestFlightUrl: https://testflight.apple.com/join/EXAMPLETEST1
```

Supply a canonical HTTPS origin with no trailing slash, credentials, path, query
or fragment. Publish the desktop catalog at
`/downloads/desktop/channels/<channel>/downloads.json`, with Linux in the adjacent
`linux.json`. For cross-origin deployments, allow unauthenticated catalog GETs
from the Web application using CORS. A proxy that sets CSP must allow the HTTPS
desktop directory and each enabled `/downloads/mobile/channels/<channel>/<platform>.json`
in `connect-src`.

The **应用程序** menu reads the mobile manifests for its clickable QR codes.
`androidApkPath`, `iosAppStoreUrl` and `iosTestFlightUrl` provide fallback links
while migrating existing sites. Omit `mobilePlatforms` for desktop-only distribution.

Configure production with the `stable` channel and test with `beta`. Give each deployment its
own release origin, installers and TestFlight invitation. The Web API advertises the
publisher only on its configured hostname and port. By default these come from
`downloadPublisher.origin`. For a dedicated
release CDN, set `server.downloadWebOrigin` to the public HTTPS origin of the Web app and
preserve its `Host` header at the reverse proxy. For example, a test app at
`https://test.example.com` can use `https://test-downloads.example.com`, while production
uses `https://app.example.com` and its own files. Leave a platform's target unset until
that environment has published its build. The personal desktop host uses its local
`downloadPublisher` configuration.

Installed hosts with a signed update feed check after startup and every four hours. Only a
new version shows **下载更新** at the lower left; a click starts differential
download (full download fallback), progress replaces the label, and completion
asks whether to restart. **重启更新** drains the backend and starts native install.
**稍后** keeps the downloaded update available from the same button.
Closing the app does not opt into installing. Development hosts and ordinary
`--acceptance` runs never install updates. Old hosts without this bridge require
one manual installation. Settings → About and KeeCo → 检查更新… offer manual checks
with explicit results.

Direct builds without a signed feed use `https://keeco.tlaic.ac.cn` by default.
Override it with `KEECO_UPDATE_ORIGIN` or `--manual-publisher-origin`. Prerelease
versions select beta, other versions select stable. Checks run at startup and
every 30 minutes. **下载更新** downloads the matching installer, checks its size
and SHA-256 and offers **查看安装包** to reveal it in Downloads. Selecting
**稍后** keeps that action available without downloading again. Development
and ordinary acceptance runs skip these checks.

Add `--pkg` to a signed direct macOS build for a PKG alongside the DMG. This
also requires a Developer ID Installer identity. For Linux run
`npm run desktop:package -- --platform linux --arch x64 --version <version>`
on matching Linux hardware with the native build tools available. Use `arm64`
on ARM. Both AppImage and deb are built. Enable execution on a downloaded
AppImage in its file properties before opening it.

The updater verifies an Ed25519-signed JSON envelope against a **bundled public
key**, then checks platform, architecture, channel, HTTPS origin and SHA-512.
Native package signature verification stays enabled. The renderer supplies no
URL or path. Personal data and keychain entries are outside the installation.

Prepare a public-only configuration outside the source tree:

```json
{
  "schemaVersion": 1,
  "feedUrl": "https://downloads.example.com/downloads/desktop/channels/beta/darwin-arm64.json",
  "channel": "beta",
  "platform": "darwin",
  "arch": "arm64",
  "publicKey": "<PEM Ed25519 PUBLIC KEY>"
}
```

Run `npm run desktop:package -- --platform darwin --arch arm64 --version <version>
--signed --update-config /absolute/public-config.json`. The signed mode requires
real publisher credentials in the release environment. macOS builds add ZIP and
blockmap alongside DMG, require Developer ID signing and notarization. Windows
uses NSIS with differential packages; set `KEECO_WINDOWS_PUBLISHER` to the exact
certificate publisher for update verification. Missing signing resources fail
the signed build. The existing ad-hoc/unsigned test pipeline remains available
without these flags. `KEECO_UPDATE_CONFIG` can supply the public configuration path
for a signed direct build. Keep the signing key on the release machine.

### Mac Developer ID signing and notarization

Use the current Node 24 workspace and the pinned electron-builder 26.17.0.
For the DMG download channel, use **Developer ID Application**, not Apple
Development, Apple Distribution, or Developer ID Installer. The private key
must remain in the macOS keychain (or the existing controlled CI credential
store); never put certificate exports, app-specific passwords or API keys in
source, release assets, logs or ordinary configuration exports.

1. Confirm that the Apple Developer account shows an active paid membership
   and Team ID. A receipt, “待处理”, or “你将很快收到相关邮件” is not activation.
   After payment, the account page may state processing takes up to 48 hours;
   do not purchase again while it is pending.
2. Open Xcode and review/accept its license and complete first-launch setup.
   Add the enrolled Apple account in Xcode Settings → Accounts, then use
   Manage Certificates to create a **Developer ID Application** certificate.
   Confirm the certificate has its matching private key in the keychain:
   `security find-identity -v -p codesigning`.
3. Once the team is active, create an app-specific password at
   <https://account.apple.com/> and store it directly in the keychain using
   the interactive command below. Enter the Apple account, Team ID and password
   only at the local prompts, not in chat, shell history or a checked-in file:

   ```sh
   xcrun notarytool store-credentials keeco-notary
   ```

   This validates credentials with Apple before storing them. Use the same
   team as the signing certificate. Configure only the non-secret profile name
   for each release shell:

   ```sh
   export APPLE_KEYCHAIN_PROFILE=keeco-notary
   npm run desktop:signing:check
   ```

   If several signing teams are present, set `CSC_NAME` to the certificate's
   name/team qualifier. `APPLE_KEYCHAIN` optionally selects a specific keychain.
   Do not combine keychain credentials with `APPLE_ID`/password or API-key env
   variables: electron-builder gives those other methods precedence. Existing
   CI may instead use the complete `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`,
   `APPLE_TEAM_ID` set, or `APPLE_API_KEY` (private file outside the repository),
   `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` set. The local check never prints secrets
   and is only a prerequisite check, not proof of successful notarization.

4. Build the current workspace into a fresh isolated output directory:

   ```sh
   npm run desktop:package -- --platform darwin --arch arm64 --signed
   ```

   Use `--arch x64` for Intel. If that version's output directory already exists,
   provide a new `--work /absolute/fresh-directory`; do not overwrite a previous
   release. Add the existing public `--update-config` only when preparing the
   separately governed automatic update channel. Ordinary signed DMG delivery
   does not require TestFlight or that channel.

Signed Mac builds check prerequisites before compiling or creating staging.
The `afterSign` hook requires strict code-signature verification, Developer ID
Application authority, hardened runtime, a valid stapled notarization ticket,
and Gatekeeper's `Notarized Developer ID` acceptance before producing DMG/ZIP.
This is necessary because the pinned builder can otherwise skip notarization
when credentials are absent, even with `mac.notarize: true`.

A successful signing build does not prove installation, permissions, keychain,
backend startup or update behavior. Run the existing isolated acceptance flow
before publishing; do not run it against the daily personal data root. Keep publication credentials and environment-specific steps outside Git.

Prepare local publication metadata with
`node scripts/release/desktop-channel.mjs --plan /absolute/plan.json --output
/absolute/new-output-directory [--private-key /private/ed25519.pem]`:

```json
{
  "schemaVersion": 1,
  "channel": "beta",
  "version": "0.0.9-beta",
  "downloadRoot": "https://downloads.example.com/downloads/desktop/",
  "targets": [
    {
      "platform": "darwin",
      "arch": "arm64",
      "directory": "/absolute/build/release",
      "acceptance": "填写真实的安装与更新验收结果及未完成项目",
      "updateAccepted": false
    }
  ]
}
```

Without a private key this creates only the installer catalog. With a key it
also validates builder metadata and artifact hashes and produces per-target
signed feeds; public promotion requires `updateAccepted: true` for every target.
For pre-promotion installed testing use `candidateName` (a unique lowercase
hyphenated label): the publication plan points to a separate
`desktop/channels/acceptance/<candidateName>/` directory and marks it candidate
only. The test build must pin that isolated feed URL. Test native installation
and relaunch in a disposable VM/OS account so an installer's default relaunch
cannot accidentally open the daily profile. Normal acceptance flags deliberately
disable updates. Do not publish candidate feeds to the active channel.

The script does not upload. Its `publication-plan.json` includes local paths and
**must not be published**. Upload listed immutable assets first, verify HTTPS,
hashes and Range, then atomically replace catalog and signed target JSON files.
Keep published links and actual acceptance records in sync. Retain the existing old
release cleanup policy: missing old blockmaps/cache means a full download,
never a reason to install an unverified patch. Key rotation requires shipping
the next trusted public key through a version authenticated by the existing key
before switching channels; do not replace a pinned key in a remote response.

`node scripts/acceptance/desktop-updates.mjs` tests the actual current-workspace
host/preload/UI using disposable SQLite, attachments, cookie/profile and keychain
identity. Update transport is explicitly simulated and no installer runs. It
does not count as Windows/macOS signed installation or bandwidth acceptance.
For release acceptance, add `--app /absolute/test/KeeCo.app --live-catalog
--publisher-origin https://downloads.example.com --channel beta --evidence /absolute/evidence`. This launches the installed app with isolated
data and reads the real HTTPS catalog before any network interception, so CSP
and CORS failures cannot be hidden by UI mocks. It still simulates update
transport and does not install an update.

Add `--catalog-only --version <version>` to that live invocation to verify only the
published installer links in the application menu and require all links to target that version,
without simulated update transport.

### Computer Use

The direct desktop builds for Windows and macOS 14+ include the native Computer
Use plugin. In a session, open **Computer use**, enable access and choose
**Connect to this desktop**. You control the desktop first. Use **Switch display
or window** to view open apps. Both modes allow the session model to read
desktop content and screenshots. **Disconnect desktop** leaves open apps running.

- **Background collaboration** is the default. The agent uses available controls
  in background windows and pauses when it needs focus or encounters your input.
- **Live control** lets one task switch between apps and use the foreground.
  Confirm to resume a running task, or stay in KeeCo and send a task in this
  conversation. Switching apps during standby cancels it. Once control starts,
  move the mouse or press a key to interrupt. Live control lasts until the task
  ends or you interrupt it. A new task needs its own confirmation for live control.

On Windows, display previews mask the area occupied by KeeCo. Select an individual
app window to see behind it.

On macOS, grant Accessibility and Screen Recording when prompted. Some desktop
actions change focus. You can also open a dedicated app window. Save any work
in that window before disabling computer control, which closes it.

### Standalone helper for the authoring fixture

`KeeComputerUse.app` is a separate per-machine macOS artifact; it is not part of
the DMG and is not installed by the desktop installer. From the release checkout,
build it with your Developer ID Application signing identity:

```sh
node scripts/interaction/build-macos-helper.mjs \
  --signing-identity 'Developer ID Application: Your signing identity'
```

Use `--development` for a local ad-hoc build. The script verifies the pinned
upstream CUA driver digest, brands and code-signs the host bundle, and writes a
build record under `.local`.

Before installing the helper, verify the signature on the built app and check the
bundled driver against the manifest. Replace `.local/KeeComputerUse.app` with the
path passed to `--output` if you changed the build destination.

```sh
helper_app=.local/KeeComputerUse.app
expected_sha256=$(node -p "require('./scripts/interaction/driver-manifest.json').components.find(({ id }) => id === 'cua-driver').sha256")
/usr/bin/codesign --verify --strict "$helper_app" &&
  printf '%s  %s\n' "$expected_sha256" "$helper_app/Contents/Resources/cua-driver" |
  /usr/bin/shasum -a 256 --check
```

Install the verified result at `~/Applications/KeeComputerUse.app` and grant
it Accessibility and Screen Recording permissions in System Settings. Discovery
is pinned to the driver SHA-256 and version recorded in
`scripts/interaction/driver-manifest.json` and
`apps/api/src/local-authoring-computer.ts`. KeeCo launches the driver only when
the installed copy matches the pin, and there is no silent fallback to desktop
capture.

## Test installer pipeline (2026-10-19)

The current desktop version comes from `apps/desktop/package.json`. Use canonical SemVer
`MAJOR.MINOR.PATCH[-prerelease][+build]`, with each numeric core component from
0 to 999 and no leading zeroes. The version in `apps/desktop/package.json` is
the default for packaging and installed-app acceptance. The host, installer
filenames, download catalogs and signed updater metadata all use this exact
version; there is no display alias or custom comparison rule. For example,
`KeeCo-0.0.9-beta-mac-arm64.dmg` is published under `desktop/v0.0.9-beta/`.
Subsequent patch betas can use `0.0.10-beta`; iterations for the same release
can use `0.0.9-beta.1`, and its stable release is `0.0.9`.

Historical `0.1.0-beta.N` records remain unchanged and sort above `0.0.9-beta`
under standard SemVer. Moving those installations to the reset version series
requires a complete installer and separate installed-upgrade acceptance; do not
reinterpret their versions or enable automatic downgrades.

`npm run desktop:package -- --platform darwin --arch arm64 --version <version>`
builds the current workspace in a fresh `.local/desktop-release/<version>/<target>`
directory. Use `--platform win32 --arch x64` for NSIS and `--platform darwin --arch x64`
for Intel DMG. `--work <new-directory>` chooses a new build directory; existing
directories are never overwritten. `--skip-build` is only for a workspace whose
server and client have already been built for the current sources.

The pipeline downloads SHA-256-pinned official Node archives, runs a scoped
`npm ci --omit=dev` in isolation, preserves runtime assets and physical workspace
module URLs without shipping symlinks, validates native architectures, and checks
every staged backend/runtime file against the actual application before signing.
Build output stays separate from the daily desktop process and data. The release
command never uploads automatically. macOS tests use ad-hoc signing; Windows
tests are unsigned. Neither counts as publisher signature verification.

Mount the DMG read-only, copy KeeCo.app into a temporary installation directory,
unmount it, then run:

```sh
node scripts/acceptance/desktop-package.mjs --app /absolute/test/KeeCo.app --version <version> --evidence .local/desktop-acceptance
```

This launches the **installed binary** without a development backend override,
with isolated SQLite/attachments/cookies/browser profile/keychain service. It
checks startup, local account, built assets, settings, shutdown and restart,
then removes the disposable data and its own keychain item. `--hold` keeps the
test open for visual inspection until `<evidence>/continue` exists. Windows
installation is a separate real-machine gate owned by the tester, never inferred
from a successful cross-build. See [the manual acceptance checklist](MANUAL-ACCEPTANCE.md).

Add `--design` to exercise the installed renderer at 1440×1000, capture the
home and settings pages, create and edit a personal event and a to-do, switch
appearance and language, and verify their saved state after restart. This flow
uses the real isolated backend without model calls, attendee invitations or
external authorization. Acceptance cookie names are scoped to the disposable
data root so separate runs cannot reuse each other's browser session.

Publish complete installers with installation instructions, known issues, checksums
and accurately scoped acceptance results. Keep signing keys, personal configuration,
tokens, server details and private evidence outside Git and release bundles.
Retain a working previous version until new installation, HTTPS downloads and catalog
links have been verified. Environment-specific publication instructions are local only.

## Layout and permissions

### Renderer recovery

The host reloads a crashed renderer with bounded backoff. A repeated crash may
escalate to one drained application restart, with a timestamp persisted in the
isolated Chromium profile to prevent restart loops across processes. Unreadable
recovery state disables automatic relaunch. Development restarts remain owned by
`scripts/dev.ts`; packaged hosts use the application relaunch path.

After a startup failure, the window shows the next action and the startup steps
that ran. Use **Try again** to reopen the same workspace or **View startup log**
to search and copy this attempt's output. The viewer keeps
the most recent 1 MiB. **Copy diagnostic details** includes the failure code, step,
time, attempt, app version and operating system. The failure page also lets you
search existing issues or open a bug report with these details on the clipboard.
Run `node scripts/acceptance/desktop-recovery.mjs` after building to smoke-test the
current workspace on macOS with disposable storage and a separate keychain identity.
This is development-host verification, not installer or other-platform acceptance.

| Path                                                 | Purpose                                          | Mode                  |
| ---------------------------------------------------- | ------------------------------------------------ | --------------------- |
| `<dataRoot>/run/host-control.sock`                   | private control channel (Windows: named pipe)    | 0700 dir, 0600 socket |
| `<dataRoot>/run/host-control.nonce`                  | one-time handshake nonce (path only on argv)     | 0600                  |
| `<dataRoot>/run/desktop-status.json`                 | sanitized status for diagnostics                 | 0600                  |
| `<dataRoot>/vault/<keyId>.key`                       | `safeStorage` ciphertext entries                 | 0600                  |
| `<dataRoot>/logs/backend.log`                        | managed backend stdout/stderr, 5 MiB rotation    | 0600                  |
| `<dataRoot>/artifacts/`                              | local documents, attachments, and folders        | 0700                  |
| `<dataRoot>/templates/`                              | personal `.docx`, `.xlsx`, and `.pptx` templates | 0700                  |
| `<dataRoot>/plugins/`                                | local package directories and installed files    | 0700                  |
| `<dataRoot>/skills/`                                 | local skill directories with `SKILL.md`          | 0700                  |
| `<dataRoot>/agents/`                                 | local `agent.json` or `agent.yaml` drafts        | 0700                  |
| `<dataRoot>/data`, `work`, `cache`, `backups`, `tmp` | local runtime and recovery directories           | 0700                  |

Default data root is `~/.keeco`. On restricted hosts where HOME is read-only the
host maps the same layout to the app-private directory and says so in status;
an explicitly chosen (`--data-root` or settings) unwritable root is a startup
failure, never a silent fallback.

KeeCo indexes personal resources at startup and when their files change. A local
plugin package enters the catalog for installation, and an agent definition enters
the authoring catalog as a draft. Existing approvals and releases remain tied to
their versions.

## Security invariants

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`; the web
  client is served from one loopback origin. The main window enables
  `webviewTag` for the native browser pool; other windows keep it off.
- Preload exposes one frozen object, `keecoHost`, whose members are an
  allow-list defined in `apps/desktop/src/preload.cjs`. Nothing else crosses
  the bridge: no generic IPC, no shell, no paths, no fetch proxy.
- Every IPC handler checks `event.sender === mainWindow.webContents` and
  `senderFrame.parent === null` and the frame URL's origin.
- Navigation to another origin is blocked (https links open in the system
  browser); downloads and permissions are allowed only from the trusted origin;
  clipboard-sanitized-write and fullscreen are granted from that origin;
  microphone capture additionally requires an explicit audio-only request from
  the trusted main frame. Camera, mixed media and embedded-frame capture remain denied.
  macOS packages declare microphone usage and the audio-input entitlement; the
  operating system still requires the user's consent.

- The master key never enters argv, URLs, renderer memory, YAML, logs or
  messages. The backend fetches it through `vault.get` on the private channel;
  when the OS keychain is unavailable the vault reports `unavailable` and the
  capability is locked (no dev-key fallback).
- One business runtime only: the managed backend. The Electron main process
  mounts no Cordis Context and runs no business code.
- Single instance lock prevents two SQLite owners. Closing the window hides to
  the tray when a tray exists; real quit drains the backend (SIGTERM, bounded
  grace, then SIGKILL) and reports an unclean drain with exit code 1. No
  background service is installed.

### 语音输入的当前边界

个人本地后端已接入 ASR。在「设置 → 语音输入」填写自己的供应商配置并保存，即可在输入框轻点麦克风开始、再次轻点停止，或长按说话、松开停止。配置默认采用流式识别，保存后输入框立即读取最新偏好。
Electron 中存在 Web Speech API 构造函数不代表识别服务可用，因此桌面端不调用浏览器识别。
配置以统一 accountId 保存在本机 SQLite，凭据经系统密钥库保护的密钥加密；不自动接入企业语音服务或复制云端凭据。点击录音后，音频发送到用户选择的第三方服务。未配置时提示配置；系统密钥库不可用时拒绝解密。
macOS 需在系统隐私设置允许 KeeCo 使用麦克风。隔离验收见 `scripts/acceptance/personal-local-asr.mjs`：默认使用协议模拟服务，`--real` 等待用户在隔离应用填写真实凭据。两种模式均通过合成中文音频测试应用采集链路，不替代安装包首次授权或物理麦克风验收。

## Platform support (honest matrix)

| Platform                            | Host code                                                                                                                                                                          | OS keychain                                                                                                                                 | Evidence                                                                          |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| macOS 14+ (arm64/x64)               | implemented                                                                                                                                                                        | Keychain via `safeStorage`                                                                                                                  | development host verified; installed package and signing need separate acceptance |
| Windows 11 (x64/arm64)              | implemented                                                                                                                                                                        | DPAPI via `safeStorage`                                                                                                                     | **not verified**; no signing certificate                                          |
| Linux (AppImage/deb)                | implemented                                                                                                                                                                        | libsecret/kwallet only; `basic_text` is refused                                                                                             | **not verified**                                                                  |
| Mobile (iOS/Android)                | not Electron; see `apps/mobile` (M0 entry + shell surface; M1 driver bridge, offline queue, drafts, authorization cache, local default and host composition; M2 ledger adaptation) | platform keystore required; the M1 loop and M2 execution are written but **unverified on a device**, blocked on toolchain/device validation |
| Wearable / restricted IoT / gateway | see `apps/device-host`                                                                                                                                                             | device-specific                                                                                                                             | hardware models unknown; protocol work continues                                  |

Desktop support is not "macOS only": Windows/Linux code paths exist and are
listed as unverified until run on real machines.

## Build and run

```sh
npm run build:server                      # packages + apps/api dist
npm run build:client                      # dist/client
tsc -b apps/desktop
cp apps/desktop/src/preload.cjs apps/desktop/dist/preload.cjs
electron apps/desktop --node-binary /path/to/node-24/bin/node
```

`--node-binary` is required in development on purpose: Electron's embedded Node
is not assumed to match Node 24 / `node:sqlite` ABI. In a packaged build the
bundled runtime is used.

Windows development and packaging automatically build `native/computer-use.exe`
with the .NET Framework 4.8 C# compiler. To build just the helper for a manual
desktop launch, run
`node scripts/release/build-computer-windows.mjs apps/desktop/dist/native/computer-use.exe`.
To cross-compile, set `DOTNET_ROOT` to a local .NET SDK installation and
`FrameworkPathOverride` to the .NET Framework 4.8 reference assembly directory
containing `mscorlib.dll`. Run `node scripts/acceptance/computer-use-windows.mjs`
on an unlocked Windows desktop to check two temporary test windows.

日常本地开发使用根目录的 `scripts/dev.ts`。它从当前工作区启动桌面应用，
自动复制并监听 sandbox preload，继续负责 TypeScript 编译、后端重启与 Vite 热更新。
macOS 默认保留 npm 安装的 `Electron.app` 路径、可执行文件和签名，避免改变钥匙串访问身份。
启动脚本检查运行时未密封后，让 `Info.plist` 中的基础显示名与应用包文件名一致，
通过 `InfoPlist.strings` 将 Dock 显示名设为 KeeCo，并刷新当前应用的 Launch Services 注册。
开发宿主就绪后使用工作区 `public/keeco.png` 设置 macOS Dock 图标，并将图案放在
1024px 画布中央的 824px 区域，四周各留 100px 透明边距；安装版使用应用包图标。

原生菜单为 KeeCo、编辑、前往、视图、窗口。设置和前往使用现有前端路由，
页面订阅桥接后才启用，刷新或崩溃时停用；浏览器访问无需桌面桥接。
编辑、缩放、全屏和窗口操作使用系统角色，退出沿用宿主的后端清理流程。
开发者工具和界面重载只在开发版显示。

Launch flags owned by the host:

| Flag                                                  | Meaning                                         |
| ----------------------------------------------------- | ----------------------------------------------- |
| `--data-root <abs>`                                   | pin the data root (also disables the UI picker) |
| `--backend-entry <file>`                              | override the backend entrypoint (development)   |
| `--node-binary <file>`                                | official Node 24 runtime for the backend        |
| `--startup-timeout-ms <n>` / `--drain-timeout-ms <n>` | readiness / drain bounds                        |
| `--no-tray`                                           | disable tray hiding                             |
| `--acceptance`                                        | reserved for isolated acceptance runs           |

## Desktop development on WSL

KeeCo runs as a Linux Electron application in Ubuntu and uses WSLg to display
its window on the Windows desktop. The steps below use the local SQLite profile
created by `npm run setup`.

1. **Install Linux dependencies.**
   Run the following in Ubuntu 24.04 or later. `fonts-noto-cjk` provides the
   fonts needed to render Chinese text.

   ```bash
   sudo apt update
   sudo apt install git curl ca-certificates unzip \
     libgtk-3-0t64 libnss3 libgbm1 libasound2t64 \
     libsecret-1-0 gnome-keyring dbus-user-session fonts-noto-cjk
   ```

2. **Install project dependencies and create the local profile.**

   ```bash
   nvm install
   npm ci
   npm run setup
   ```

   The default app port is 9900, and the Vite port is 9901.

3. **Start the desktop app.**
   From the KeeCo checkout in the same Ubuntu terminal, run the following.

   ```bash
   export XDG_CURRENT_DESKTOP=GNOME
   dbus-update-activation-environment --systemd DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP
   systemctl --user start gnome-keyring-daemon.socket
   npm run dev
   ```

   If prompted, create or unlock your GNOME keyring in the system dialog.
   KeeCo opens its main window after the local backend is ready.
   From another Ubuntu terminal, check the default local backend.

   ```bash
   curl -fsS http://127.0.0.1:9900/health/ready
   ```

   Expect `ready: true` and `database: sqlite`. For subsequent launches,
   activate the project Node version with `nvm use` and repeat step 3.
   Press `Ctrl+C` in the launch terminal to stop KeeCo.

### Troubleshooting

- **The terminal says VITE ready, but the desktop window has not opened.**
  Check the Windows taskbar for **Unlock Keyring (Ubuntu)** and complete the
  prompt. `VITE ready` confirms that the frontend development server is up.
- **A taskbar icon appears, but the window is blank or invisible.** If its title
  includes `[WARN:COPY MODE]`, see the
  [WSLg display issue](https://github.com/microsoft/wslg/issues/1456).
  Restarting WSL can restore the display session. Save any work running in WSL
  before using `wsl --shutdown` in PowerShell.
- **Electron reports that its binary could not be downloaded.** From the
  checkout, run `node node_modules/electron/install.js` to retry the download
  for the installed Electron version. Check access to GitHub Releases if the
  download still fails.

## Packaging

Use the default `--distribution direct` for Mac DMG releases. Signed releases
require Developer ID, notarization and actual installed-package acceptance.
The retained `mas-dev`/`mas` options are experimental.

`electron-builder.yml` consumes staged inputs produced by the release step:
`staging/node` (official Node 24, SHA-256 pinned in the release manifest) and
`staging/backend` (production-only install of the backend workspace with
`--ignore-scripts`; native modules are the target platform's published
prebuilds, and nothing is compiled or rebuilt).

```sh
node apps/desktop/scripts/verify-package.mjs --resources <staged-resources> [--app <bundle>] [--strict]
```

Mac signing uses `scripts/release/mac-code-sign.cjs` to identify actual Mach-O
code and deduplicate framework symlinks; static fonts, images and locale files
are sealed by the enclosing app signature. Strict recursive verification,
notarization and Gatekeeper assessment remain required.

The verifier checks the bundled Node version, a real `node:sqlite` create +
`VACUUM INTO` restore drill, backend entrypoint, numbered migrations, client
assets, the sealed config template, signature state and update-channel state.
Missing certificates or an installed build are reported as `blocked`, never
`pass`.

Update policy: no feed is configured. When one exists it must be signed and a
failed update must leave the current version runnable; the installed-build
drill is listed as blocked until a signed release exists. Backups live under
`<dataRoot>/backups`; restore is performed against a **new** isolated data root
and takes effect only after explicit user enablement (no overwrite of the live
personal database).

## Host acceptance drills

The host-side half of the failure/upgrade/recovery drills. Backend-run
semantics belong to the shared execution ledger; the host verifies process, permissions and
honest status around them:

- crash mid-run → the supervisor reports `restarting` then `ready` with a
  restart count; the UI never shows "completed" based on process liveness;
- real quit during work → SIGTERM, bounded drain, SIGKILL only after the
  grace; an unclean drain exits non-zero and is reported as failed;
- upgrade while running → old version drains before the new one starts; a
  failed update leaves the current version runnable (update feed unconfigured
  today, so this stays `blocked` in the verifier);
- backup/restore → restore goes to a new isolated data root and takes effect
  only after explicit enablement; the live personal database is never
  overwritten;
- keychain becomes unavailable mid-session → vault reports `unavailable`,
  credential features lock, no dev-key fallback;
- budget reconciliation is displayed from backend receipts, never recomputed
  or released by the host.

Each drill requires its own isolated acceptance result. Procedures and evidence
rules are in `MANUAL-ACCEPTANCE.md`; `manual` and `blocked` never count as passed.

## Runtime versions

| Component        | Version                                                     | Verification                                                                                  |
| ---------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Electron         | exact pin in `apps/desktop/package.json`                    | `electron --version` in the staged app must equal it; a mismatch is a startup/package failure |
| electron-builder | `26.17.0` (dev)                                             | build step version, recorded in the release manifest                                          |
| Bundled Node     | official Node 24.x matching `.nvmrc`/`engines` (`>=24 <25`) | `node --version` on the bundled binary; `verify-package.mjs` refuses non-24                   |
| SQLite           | `node:sqlite` from the bundled Node                         | create + `VACUUM INTO` restore drill in `verify-package.mjs`                                  |
| Client build     | existing `src/client` toolchain, unchanged                  | `dist/client/index.html` asset check                                                          |

The package manifests and lockfile are authoritative. A version that cannot be
verified on a platform stays unverified in that platform's acceptance results.

## Known external blockers

- Windows/macOS signing certificates and notarization credentials.
- Windows and Linux real-machine runs (including tray/keychain backends).

## 本机文件与系统分享

在桌面端使用已关联本机目录的项目：新会话在「选择项目」中选「打开本地文件夹」，已有会话从会话菜单「添加到项目」。可以对 KeeCo 说「在文件管理器里显示 本周/报价.pdf」或「把 本周/报价.pdf 交给系统分享」。路径相对于所选目录，KeeCo 直接操作本机原件，无需先上传或导入。

| 会话工具           | 操作与回执                                                                   |
| ------------------ | ---------------------------------------------------------------------------- |
| `os.files.inspect` | 返回原件的大小、修改时间和版本。后续操作可指定该版本，文件变动后需重新核对。 |
| `os.files.reveal`  | 在访达、资源管理器或桌面文件管理器中定位文件。                               |
| `os.files.open`    | 用系统默认应用打开支持的文档。应用中的编辑可能改变原件。                     |
| `os.share.file`    | 调起本机分享菜单或带附件的邮件草稿。由你选择接收方并完成发送。               |

会话需有文件读取权限，项目还需授权读取项目文件。文件上限为 32 MiB。定位、打开和分享前，桌面端会显示原件的完整路径供你确认，默认取消。拒绝、取消或文件被替换后不会继续交接。可用同一任务 ID 和调用 ID 核对会话工具回执及插件审计记录。插件审计只保留目标摘要，不保存文件正文或路径。

### KeeCo 内的文件

在桌面端的产物或资料库中右键单个文件，可定位、用本机应用打开、另存副本，或交给系统分享。文件夹只支持定位。另存时请选择 KeeCo 数据目录以外的新文件名，现有文件不会被覆盖。打开不受支持的文件类型时只会定位文件。

每个系统有两个可独立停用的插件。文件插件（`macos-files`、`windows-files`、`linux-files`）只按当前选择读取文件或列出目录。分享插件（`macos-share`、`windows-share`、`linux-share`）只读取一个获准的文件。macOS 打开分享菜单，Windows 需能识别唯一的系统共享命令，Linux 需桌面邮件处理程序和 `/usr/bin/xdg-email`，会打开带附件的邮件草稿。由用户选择收件方并发送。

在同一菜单中选择「本机操作记录」可查看此文件最近 20 次操作，展开后核对权限、插件版本、安装和调用 ID。停用插件后仍可查看有权访问的文件记录。系统接收分享请求时无法证明已发送。遇到结果待核对，请先检查本机应用，避免重复发送。

### 系统日历、提醒事项和通讯录

这三类内容只保存在操作系统里，KeeCo 不另存一份。

| 插件                | macOS                                | Windows 和 Linux                             |
| ------------------- | ------------------------------------ | -------------------------------------------- |
| `calendar`          | 查看、新建、修改、删除日程           | 在默认日历应用里打开填好的日程，由你保存     |
| `desktop-reminders` | 查看、新建、修改、完成、删除提醒事项 | 系统没有对应的功能，不显示该插件             |
| `desktop-contacts`  | 查找、新建、补充、删除联系人         | 在默认通讯录应用里打开填好的联系人，由你保存 |

macOS 第一次使用时会弹出系统授权。拒绝后可在“系统设置 → 隐私与安全性”里重新打开，也可以在插件详情的“系统权限”里查看当前状态。

macOS 的读写由辅助程序 `apps/desktop/native/system-records.swift` 完成。`scripts/dev.ts` 会在启动前编译它，源码或构建脚本变化后自动重新编译。
