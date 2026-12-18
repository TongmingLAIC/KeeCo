# KeeCo mobile

Android and iOS package the shared application UI. Business operations run in a
separate trusted JavaScript realm over native SQLite, cryptography, encrypted
credential storage, network and private-file facilities. The renderer never
receives database paths, host credentials or an entity-ID generator.

## Source owners

| Path                                                                    | Responsibility                                                                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `src/`                                                                  | Browser-safe contracts and native facility interfaces                                     |
| `host/trusted-entries.ts`                                               | Trusted lifecycle and shared owner composition                                            |
| `host/trusted-chat-entries.ts`, `host/harness-runtime.ts`               | Shared session admission, Harness orchestration, durable run recovery and model execution |
| `host/trusted-control-entries.ts`, `host/trusted-capability-entries.ts` | Shared run approval and capability settings                                               |
| `host/trusted-memory-entries.ts`                                        | Shared memory documents, input selection and event trace access                           |
| `host/trusted-meeting-entries.ts`                                       | Shared meeting service, capture state, transcript and evidence binding                    |
| `host/trusted-speech-entries.ts`                                        | Shared ASR preferences, authorized model selection and bounded speech streams             |
| `host/trusted-attachment-entries.ts`                                    | Shared artifact metadata, authorization and chunked attachment operations                 |
| `host/trusted-device-entries.ts`                                        | Account-bound system operations, tool authorization and artifact import/export            |
| `android/`                                                              | Android WebView, QuickJS, SQLite, Android Keystore and native facilities                  |
| `ios/`                                                                  | WKWebView, JavaScriptCore, SQLite, Keychain and native facilities                         |
| `../../src/client/shared/api/mobileNativeTransport.ts`                  | Existing shared UI API contracts mapped to the typed native bridge                        |

The native hosts use the same session, meeting, artifact, model and Harness
owners as the desktop host. Phone-specific code adapts facilities and lifecycle;
it does not define a separate conversation or meeting data model. Shared file
content remains read-only in the phone UI.

Approval covers the requested operation or query. Preinstalled tools use
shared capability discovery, meeting and memory operations. The shared permission
owner allows session-owned operations by default and enforces explicit ask
and deny settings. The trusted host reports which capabilities are available
so the UI can hide unsupported pages.

Personal streaming ASR currently accepts the OpenAI-compatible provider. The
settings page uses the host's supported provider/mode list; unsupported choices
are not presented as working saved settings. Enterprise speech uses the existing
connected-resource authorization owner.

## Phone facilities

Both hosts provide SMS composition, one contact phone-number selection, calendar
query/create, photo/video selection, image saving, file import/export, text
sharing, clipboard write, dialing and HTTPS opening. The shared conversation
menu offers photos/videos and files. Shared file actions export through the
system document picker and save images to Photos. Other operations are registered
in the existing tool catalog and use the shared approval owner.

A device action belongs to the plugin whose `keeco.yaml` declares it under
`permissions.device.action`, and its tool takes the approval class from that
operation's `effect`. An action that no shipped manifest declares cannot run.
When an agent run reads device data, the host first appends a `device.access`
event to the run with the action, its scope and the item count, never the
content.

Keep KeeCo in the foreground for system operations. You send messages and mail
from the system editor. `opened` only confirms a handoff. For Notes, choose
Notes in the share sheet and confirm the save there. KeeCo has no direct access
to the Notes library. `contact.pick` exposes only the chosen name and number.
`calendar.create` opens the system editor. `event.create` saves directly after
approval. KeeCo never reads the clipboard.

### System data

Both hosts read and change system data for an agent. A host offers an action only
when its `device.describe` lists it.

| Data             | Actions                                                                        | Plugin                | iOS | Android |
| ---------------- | ------------------------------------------------------------------------------ | --------------------- | --- | ------- |
| Calendar         | `calendar.read`, `calendars.read`, `event.create`, `event.delete`              | `calendar`            | yes | yes     |
| Contacts         | `contacts.read`, `contact.create`, `contact.delete`                            | `contacts`            | yes | yes     |
| Photos, videos   | `photos.read`, `albums.read`, `photo.fetch`                                    | `photos`              | yes | 9+      |
| Location         | `location.read`                                                                | `location`            | yes | yes     |
| Apple Maps       | `maps.search`, `maps.route`, `maps.open`                                       | `location`            | yes | no      |
| Mail and print   | `mail.compose`, `print.pdf`                                                    | `device-actions`      | yes | no      |
| Wallet, Safari   | `wallet.add`, `readingList.add`                                                | `device-actions`      | yes | no      |
| Document scanner | `document.scan`                                                                | `device-actions`      | yes | no      |
| Translation      | `text.translate`                                                               | `device-actions`      | 18+ | no      |
| Device status    | `status.read`                                                                  | `device-actions`      | yes | yes     |
| Permission state | `access.read`                                                                  | `device-actions`      | yes | yes     |
| Scheduled notice | `notification.schedule`                                                        | `alarms`              | yes | yes     |
| Alarm and timer  | `alarm.set`, `timer.start`                                                     | `alarms`              | yes | yes     |
| Manage alarms    | `alarms.read`, `alarm.cancel`                                                  | `alarms`              | no  | yes     |
| Reminders        | `reminders.read`, `reminder.create`, `reminder.complete`, `reminder.location`  | `reminders`           | yes | no      |
| Text messages    | `sms.read`, `mms.read`                                                         | `sms`                 | no  | yes     |
| Call history     | `calls.read`                                                                   | `calls`               | no  | yes     |
| Others' notices  | `systemNotifications.read`                                                     | `notification-access` | no  | yes     |
| New arrivals     | `signals.read`                                                                 | `device-actions`      | no  | yes     |
| Weather          | `weather.read`                                                                 | `weather`             | yes | no      |
| Wi-Fi name       | `wifi.read`                                                                    | `device-actions`      | yes | yes     |
| Home devices     | `home.read`, `home.set`                                                        | `home`                | yes | no      |
| App usage        | `usage.read`                                                                   | `app-usage`           | no  | yes     |
| Paired Bluetooth | `bluetooth.read`                                                               | `bluetooth`           | no  | yes     |
| Nearby Bluetooth | `bluetooth.pick`                                                               | `bluetooth`           | yes | no      |
| Steps            | `steps.read`                                                                   | `motion`              | yes | no      |
| Music library    | `music.read`                                                                   | `music`               | yes | yes     |
| Music playback   | `music.control`                                                                | `music`               | yes | no      |
| Folders          | `folder.grant`, `folders.read`, `folder.list`, `folder.fetch`, `folder.revoke` | `folders`             | yes | yes     |
| System settings  | `settings.read`, `settings.set`, `settings.open`                               | `phone-settings`      | yes | yes     |

For operations requiring confirmation, KeeCo follows these steps.

1. The app shows the query filters or the proposed change for confirmation.
   `photo.fetch` previews the photo or a video frame. Deletion or completion
   shows the affected item.
2. The system may ask for permission on first use.
3. If the system denies access, open the plugin's system permissions or
   device settings to review access.

`status.read`, `settings.read`, `access.read`, `folders.read` and `signals.read`
return what the system gives every app or what the person already handed over,
so they run without a confirmation.

For operations listed in `mobileDeviceApprovable`, the host can pass the
person's approval of the exact call to the device. iOS still asks for system
permission and shows targets that only the device can identify.

Each page returns at most 100 records. On iOS the person confirms the query
scope once. Continue in the same run with the returned `cursor` and unchanged
filters. Each page is audited. Opening a file or photo needs separate approval.
Calendar and usage reads span at most 31 days, steps 7 days. Records carry a
`ref`. A photo `ref` is an opaque token minted by
a confirmed `photos.read` and lasts until the app exits; the library's own
identifier stays native. `photo.fetch` returns an attachment: a photo as a JPEG
at most 2048 pixels on its long edge without the original's metadata, a video as
its original file when it is at most 16 MB. A limited photo grant reads only the
items the person selected for the app.

The person bounds what a domain may read on the plugin's page: how far back
messages and call history go, service numbers only for messages, which
calendars, approximate or precise location, and which apps' notifications.
`mobileDeviceScopes` in the device contract defines the scopes and their
defaults: messages and calls 30 days, messages from service numbers only,
approximate location, all calendars, and no app's notifications. Until the
person adds an app, `systemNotifications.read` ends as `outside_scope`.
The trusted host stores the scope per account and narrows every query to it
before the native side runs; a caller's own conditions can only narrow further,
and no tool changes a scope. The same page shows each system permission the
plugin needs and raises its prompt, or opens its settings page, when the person
taps.

The trusted host removes verification codes from `sms.read`, `mms.read` and
`systemNotifications.read` records before a run sees them and marks such a
record `redacted`. On the phone that read it, the result offers "copy code": the
native side reads that one message again and puts its code on the clipboard. The
code never returns to the page or the run.

A folder is reachable only after the person picks it in the system folder
picker. `folder.list` and `folder.fetch` take a path relative to that folder
and cannot leave it; `folder.revoke` drops the grant. Grants belong to the
device, like system permissions.

The messages, call history and notification plugins each have a "new arrivals"
switch, off by default. While it is on and KeeCo runs, the trusted host collects
once a minute what arrived in that source since the switch was turned on, within
the domain's scope, removes verification codes and keeps the records in an inbox
on the phone. `signals.read` hands them to an agent and deletes them. Nobody
confirms a collection; the switch is its authority.

`mobileDeviceSensitivity` in the device contract gives each read a level. A
result carries it as `sensitivity`, and `trust: external` when the content was
written by someone else. On the "Phone data" settings page the person can name
the models that may receive L2 data; a run on another model then gets
`model_not_allowed`. With no model named, every model may. The same page lists
each data plugin with its state and the latest reads: action, time and count,
never content.

Text or one file shared to KeeCo from another app's share sheet lands in the
open composer as a draft or an attachment. On iOS the share extension writes it
to the App Group container and opens KeeCo, which takes it and deletes it.

`weather.read` uses WeatherKit and returns the attribution Apple requires
alongside the data. `wifi.read` gives the network name only with precise
location allowed. `home.set` switches lights, switches, outlets and fans or
sets a light's brightness, and always confirms on the device; locks,
thermostats and sensors end as `home_unsupported`.

Settings are a closed catalogue, `mobileSettings` in the device contract; an
agent names a setting only by a catalogue key. `settings.set` returns the
`previous` value, which undoes the change when written back. A setting the host
cannot change ends as `settings_panel_required`, and on Android `settings.open`
opens its system page for the person to switch.

- iOS reads brightness, dark mode, media volume and Low Power Mode, and changes
  brightness.
- Android changes brightness, screen timeout, the three volumes, ringer mode and
  Do Not Disturb. Brightness and screen timeout need the "modify system
  settings" special access, ringer mode and Do Not Disturb the Do Not Disturb
  access; without it the action shows the shortcut to that settings page and
  ends as `permission_denied`.
- With Shizuku installed, running and authorized, Android also switches Wi-Fi,
  Bluetooth, mobile data, airplane mode, battery saver and dark mode. The
  Shizuku service takes a catalogue key and a value and nothing else.

An agent on a host that serves `calendar.read` gets that tool in place of
`calendar.list`. On iOS, `maps.search` sends a place name or address to Apple
Maps and returns up to five matches. Clarify ambiguous destinations before
using a match for directions. `maps.route` rounds the origin to two decimal places
before estimating distance and travel time when approximate location is enabled.
`maps.open` hands directions to Apple Maps.

### Clock on iOS

In Shortcuts, create two shortcuts with the exact names below. In each one,
use **Get Dictionary from Input** on **Shortcut Input** to parse the
[JSON text KeeCo passes to Shortcuts](https://support.apple.com/guide/shortcuts/apd624386f42/ios).
Use **Get Dictionary Value** on that dictionary for each key.

- `KeeCo 时钟闹钟` — In **Create Alarm**, set the time to `time` (local
  `HH:mm`) and the label to `label`. Keep repeat off. KeeCo accepts only the
  next unambiguous occurrence of that minute.
- `KeeCo 时钟计时器` — In **Start Timer**, set the duration to `seconds` and
  the unit to seconds.

Check Clock after each handoff. KeeCo cannot verify the result, list or cancel
iOS alarms. Scheduled notifications are a separate action.

### Platform differences

- On iOS, KeeCo cannot read SMS, call history, other apps' notifications or app
  usage. The scanner, translation and Bluetooth picker require a physical device.
- Android has no system weather source and no common home-device API.
- On Android, KeeCo lists and cancels its own alarms. Timers open in Clock.
- `systemNotifications.read` needs notification access and `usage.read` usage
  access, which Android grants only from its settings pages. The notification
  listener answers confirmed reads; it queues arriving notifications only for
  the apps of a "new arrivals" subscription.
- Android 15 and later hide the SMS permission of an app installed from a file
  until the person allows restricted settings on the app's settings page.
- `location.read` returns an empty `place` on an Android phone without a
  geocoder.
- Step counts come from the phone's motion coprocessor, which Android exposes
  only since boot; `steps.read` is iOS only.

The iOS app carries `ios/App/App/App.entitlements` and two extensions,
`KeeCoShare` (share sheet) and `KeeCoAlarm` (compatibility with existing
AlarmKit countdowns).
Before a device or TestFlight build signs, the App ID needs App Groups
(`group.cn.ac.keeco`, also on the share extension), HomeKit, Access Wi-Fi
Information, WeatherKit and Communication Notifications, and the two extension
App IDs `ac.cn.tlaic.keeco.share` and `ac.cn.tlaic.keeco.alarm` must exist.

The current signing profile lacks HealthKit and NFC entitlements, so
`health.summary` and `nfc.read` are unavailable. Enable `KEECO_HEALTHKIT`
or `KEECO_NFC` only with the matching signed capability. Health queries cover
one metric for up to seven days. NFC reads only NDEF text and URLs.

The iOS usage strings live in `ios/App/App/AppInfo.plist`. To run the device
tests on a simulator, grant `calendar`, `contacts`, `photos`, `reminders`,
`location` and `media-library` to the test host with `xcrun simctl privacy`, add
at least two images and one video with `xcrun simctl addmedia`, and set the
location to `31.2304,121.4737` with `xcrun simctl location`.

The Android device tests run on a dedicated emulator after
[seed-device-data.sh](scripts/seed-device-data.sh) has put the test data on it.
Pass `-e isolatedDevice 1 -e deviceData 1` to the instrumentation. The tests
answer the confirmations and the system permission prompts themselves.
`refusedPermissionLeadsToSettings` runs with `-e refused sms` after `pm revoke`
and `pm set-permission-flags … user-fixed` on `READ_SMS` for the test app.

Files and media are bounded to 16 MB and imported into the existing authorized
artifact owner. Export accepts an attachment ID, not a path or arbitrary URL.
Image saving requires Android 10+; older Android hosts omit that action from
`device.describe`. iOS uses add-only Photos authorization. iOS 17+ event creation
uses EventKitUI without calendar-read access; older iOS needs legacy EventKit
authorization. File parsing/analysis still depends on the existing artifact
pipeline and is not implied by successful native file selection.

`device.start/poll/cancel` binds short-lived jobs to the current account. System
handles and document URLs remain native. Agent calls revalidate session and tool
authorization while waiting. Cancellation releases owned data and rejects late
results; Android cannot force-close another application's picker after it opens.

Incoming peer session approvals use the same `run.approval.decide` owner as
local controls. A peer needs an explicit `approval.respond` grant; the receiver
checks the requested session, run tenant and human owner before forwarding the
unchanged decision digest. Stale requests and persistent permission changes are
refused. This enables the approval adapter, not background execution of system
UI: native pickers and confirmation screens still require the phone foreground
and user interaction. Reverse computer-to-phone system-operation acceptance is
tracked separately from the adapter's protocol tests.

## Build

Use the workspace's Node version and installed Android/iOS toolchains.

Android launcher resources use the KeeCo mark in `public/logo-mark.svg`.
`mipmap-anydpi-v24` contains the square and round Android 7 vector icons.
`mipmap-anydpi-v26` uses a solid black background and a white mark that also
serves as the themed monochrome layer. Keep these vectors aligned with the
brand artwork. The adaptive mark fits within the central 66dp safe circle.

```sh
node apps/mobile/scripts/build-trusted.mjs
node apps/mobile/scripts/build-ui.mjs
node apps/mobile/ios/App/prepare.mjs
apps/mobile/android/gradlew -p apps/mobile/android :app:assembleDebug :app:assembleDebugAndroidTest
```

On a fresh checkout, build the workspace packages and sync the Capacitor
Android project once before running Gradle. `build-ui.mjs` resolves `@keeco/*`
through the package export maps (`packages/*/dist`), and `dist-ui/` and
`android/capacitor-cordova-android-plugins/` are generated and ignored by git;
`android/app/capacitor.build.gradle` applies the latter's
`cordova.variables.gradle`, so Gradle fails during configuration without it.
Build the packages again after switching branches or pulling, otherwise
`build-ui.mjs` reports `MISSING_EXPORT` for symbols the stale `dist` lacks.

```sh
npm run build:server
node apps/mobile/scripts/build-ui.mjs
cd apps/mobile && npx --no-install cap sync android
```

Android `preBuild` then reruns the shared UI build, `cap copy android` and the
trusted bundle sync on every build, so later builds only need the `gradlew`
line above. On Windows, the project skill in
`.agents/skills/android-build-windows/SKILL.md` covers toolchain setup, the
first sync and common Gradle, Capacitor and adb failures.

Both trusted bundles are built from current workspace source. The shared build
policy rejects Node builtins, PostgreSQL and Node module loaders. It lowers async
functions and generators so the portable Harness preserves each run's async
context. Android's QuickJS adapter recognizes both native and tracked Promise
brands without changing their continuation handling.

`dist-trusted/` and the iOS generated carrier belong only to the trusted host.
They must never be copied into the renderer's public assets. Android `preBuild`
refreshes the shared UI assets and the trusted bundle. iOS requires
`prepare.mjs` before Xcode builds.

For Android instrumentation, use the independent acceptance application ID on
a dedicated emulator, rather than installing over the daily app:

```sh
apps/mobile/android/gradlew -p apps/mobile/android -PkeecoTestBuildType=acceptance :app:assembleAcceptance :app:assembleAcceptanceAndroidTest
adb -s "$ANDROID_SERIAL" install -r apps/mobile/android/app/build/outputs/apk/acceptance/app-acceptance.apk
adb -s "$ANDROID_SERIAL" install -r apps/mobile/android/app/build/outputs/apk/androidTest/acceptance/app-acceptance-androidTest.apk
adb -s "$ANDROID_SERIAL" shell am instrument -w -r -e class ac.cn.tlaic.keeco.trusted.TrustedEngineInstrumentedTest ac.cn.tlaic.keeco.acceptance.test/androidx.test.runner.AndroidJUnitRunner
adb -s "$ANDROID_SERIAL" uninstall ac.cn.tlaic.keeco.acceptance.test
adb -s "$ANDROID_SERIAL" uninstall ac.cn.tlaic.keeco.acceptance
```

Set `ANDROID_SERIAL` to that emulator's actual serial. These tests execute the
packaged trusted bundle in native QuickJS with isolated SQLite files and secret
slots; they verify identity, authenticated plugin projections, restart and
lifecycle behavior. They make no model calls and do not establish physical-device
or background-recording acceptance. Gradle tracks workspace package sources,
export maps and mobile build scripts so changes to portable owners also rebuild
the trusted asset; package build outputs are excluded from those inputs.

## App updates

Settings → About checks the native version and build against
`/downloads/mobile/channels/<channel>/<android-or-ios>.json`. The default
origin is `https://keeco.tlaic.ac.cn`. Use `KEECO_UPDATE_ORIGIN` and
`KEECO_UPDATE_CHANNEL` at Android build time to override the origin and channel;
the iOS packaging script takes `--update-origin` and `--update-channel`.
Android uses beta for prerelease versions. iOS uses beta for a TestFlight
receipt. Both use stable otherwise.

Android verifies the APK length, SHA-256, identity, version and signer
before handing it to the system installer. If prompted, allow KeeCo to
install apps, then return and tap Install again. iPhone and iPad open the
published App Store or TestFlight link. Use an increasing build
number for each upload of the same iOS version.

Use [client release publishing](../../docs/release-updates.md) for the new
version, release notes and download QR codes. Include the target platforms
in `downloadPublisher.mobilePlatforms`. The unified command runs both Android
production checks below and restores the previous manifests on failure.

## Android production releases

Build `:app:assembleRelease` with `-PKEECO_ANDROID_VERSION_NAME=1.2.3` and
`-PKEECO_ANDROID_VERSION_CODE=123`, choosing a new name and a higher code
for each release. Keep the application ID `ac.cn.tlaic.keeco`. Sign on the
release workstation with the production signing identity introduced in KeeCo
`0.6.0`. Keep the private signing material and the official HTTPS origin in the
release operator's private configuration.

Run the release commands from the repository root with Node 24, npm 11 and the
Android SDK Build Tools (`aapt2` and `apksigner`) on PATH. The website check also
uses Playwright Chromium and the macOS Swift toolchain. Install Chromium with
`npx playwright install chromium` on the release workstation when needed.

For sites still using a static `androidApkPath`, run the two steps separately.

1. Stage the signed APK in a new directory. Staging verifies the APK's signing
   certificate across supported Android versions and checks the application ID,
   version, release manifest and that the native code is `arm64-v8a` and
   `armeabi-v7a` only. It writes the versioned APK and `SHA256SUMS.txt`.

   ```sh
   npm run android:release -- stage --apk /path/to/signed.apk --output .local/android-release-0.6.1
   ```

2. Upload those two files to the version directory reported by the command.
   Serve the APK as an attachment with media type
   `application/vnd.android.package-archive`. Keep published version directories
   immutable. In the production site's `stable` download publisher, set
   `androidApkPath` to the exact path reported by staging and include `android` in
   `mobilePlatforms`. Apply the publisher configuration with the existing
   deployment procedure.
3. Run the website check with the staged APK and the official HTTPS origin from
   the private release configuration. The check downloads the live artifact,
   validates it against the staged bytes and checksum file, then checks the link
   and scans the QR code in the lower-left **Applications → Android** menu.
   The link and QR code must point to the staged APK URL on the official site.

   ```sh
   npm run android:release -- verify \
     --apk .local/android-release-0.6.1/KeeCo-0.6.1-android-production.apk \
     --origin "$KEECO_ANDROID_OFFICIAL_ORIGIN"
   ```

Release announcement requires both commands to pass. If website verification
fails after activating the new path, restore the previous verified publisher path
and check the affected download entry before retrying.

## iPad and TestFlight packaging

Use TestFlight for iPhone and iPad. The full Mac desktop uses DMG. The iOS-on-Mac compatibility app retains mobile capability limits.

iPad uses the shared wide navigation and compact navigation below the existing
viewport breakpoint. The native host offers the same destinations at either
size. All four iPad orientations and resizable windows are enabled; multiple
independent scenes remain disabled. File access retains the mobile host's
existing authorization and preview/export boundaries.

With Node 24 on PATH and an authorized Xcode developer account, run:

```sh
node apps/mobile/ios/package-testflight.mjs --version 0.0.17 --build 17
```

Use a fresh build number for every upload. The script rebuilds current workspace
assets, archives Release for iOS, and exports an App Store Connect IPA. It refuses
to overwrite an output directory. Signing/export errors retain the archive for
diagnosis. It does not upload or allocate testers; Apple validation, processing,
export compliance and TestFlight availability must be confirmed separately.

`KeeNativeBridgeIntegrationTests/testIPadWindowResizingRetainsDraftAndNativeNavigation`
uses isolated storage and the real native bridge to check iPad window dimensions,
draft retention and navigation. It makes no model calls. Physical multitasking,
floating/docked keyboards and TestFlight installation remain separate checks.

The app privacy manifest declares container/bundle file metadata access
(`C617.1`) and elapsed-time measurement for peer rate limits (`35F9.1`). SDKs
retain their own manifests. This is not a substitute for App Store Connect's
data-collection disclosures or the privacy policy for configured services.

## Verification boundaries

Native tests live in `android/app/src/androidTest` and `ios/App/AppTests`.
They use independent database and attachment directories and close their owners
before deleting them. Controlled protocol fixtures are regression tests, not
real-model acceptance. Real-model tests require an explicitly supplied isolated
gateway and skip when it is absent; no production credential is embedded in the
app or tests.

The real-service tests cover natural multi-turn chat, real streaming ASR,
attachment byte recovery and meeting analysis through the shared runtime. Recording codec/playback tests distinguish
actual microphone capture from synthetic audio input. Test results must state
which platform, input source and path actually ran; compilation or a Node VM
pass is not native application acceptance.

Physical-device background recording, store signing/release, every desktop
plugin and arbitrary external tool approval remain separate acceptance scopes.
See [Android build](android/app/build.gradle), [iOS](ios/README.md), the
[trusted ABI](TRUSTED-ABI.md) and the
[isolated acceptance rules](../../scripts/acceptance/README.md).
