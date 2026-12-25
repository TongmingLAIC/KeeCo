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
and file sharing, clipboard write, dialing and HTTPS opening. The shared conversation
menu offers photos/videos and files. Shared file actions export through the
system document picker and save images to Photos. Other operations are registered
in the existing tool catalog and use the shared approval owner.

A device action belongs to the plugin whose `keeco.yaml` declares it under
`permissions.device.action`, and its tool takes the approval class from that
operation's `effect`. An action that no shipped manifest declares cannot run.
Before returning device data to an agent, the host appends a `device.access`
event with the action, scope and item count. Recent access shows the outcomes
of system operations started by you or a task. Expand a receipt for its
device, plugin installation, request ID, task and failure reason. Task
receipts use `device.operation` events. They omit paths, file contents,
message text, transcripts and arbitrary native diagnostics.

Keep KeeCo in the foreground for system operations. You send messages and mail
from the system editor. `opened` only confirms a handoff. When explicitly
requested, KeeCo can offer the iOS share sheet or open a compatible Android
notes editor with `note.create`. Neither route verifies that a note was saved.
An agent asked to write a note directly must explain the limitation. Discovery,
on-demand tool loading and dispatch of existing bindings enforce this distinction.
`contact.pick` exposes only the chosen name and number.
`calendar.create` opens the system editor. `event.create` saves directly after
approval. KeeCo never reads the clipboard.

### System data

Each host offers the actions listed by `device.describe`. Some are available
only in the [personal controls](#personal-system-integrations) on the phone.
In the plugin column, `*` stands for `ios` or `android`. Each name refers to
a separate installation. A bridge without a platform identity offers no phone
actions. Use the plugin list to review a disabled replacement. Permission
checks, scope controls and recent access belong to the device status and
permissions plugin. Turning it off does not revoke permissions in OS settings.

On a first request, the iOS photo plugin can ask to add only. The calendar
plugin offers the same choice on iOS 17 or later. On Android the calendar and
contacts plugins can request just read access, and location can request just
approximate access. These options appear only when the phone reports that
they are available. Only the person can start `access.minimum`. It never falls
back to a broader request or opens settings. Check the requested and returned
scope in recent access. A refusal does not count as a successful grant.

Android can grant another permission in the same group without a second
system prompt. To add missing read or write access or request precise
location, use the explicit `access.expand` control in the plugin. It checks
the current grant against the one shown before requesting the change.

With limited access, use the photo plugin to change which photos and videos
KeeCo can access on iOS 15 or later and Android 14 or later. Android may also
offer full access. On iOS 18 or later, the contacts plugin can open the
system contact access picker. If the picker cannot remove an item, use system
settings. Only the person can start `access.select`. Its receipt identifies
the permission and whether the picker opened. It does not list the selected
items or claim that access changed. A new selection invalidates outstanding
reads and continuation pages for that source, even if access stays limited.

Use `contact.pick` to select one name and phone number, or `media.pick` to
import only chosen media. Neither needs broad read access. Check the account
and details on the phone before editing or deleting a contact. If a contact is
linked to multiple underlying entries, the operation stops. If a write reports
`write_unverified`, check the destination before retrying.

| Data              | Actions                                                                                           | Plugin                        | iOS                 | Android      |
| ----------------- | ------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------- | ------------ |
| Calendar          | `calendar.read`, `calendars.read`, `event.create`, `event.update`, `event.delete`                 | `*-calendar`                  | yes                 | yes          |
| Calendar editor   | `calendar.create`                                                                                 | `*-calendar`                  | editor              | handler      |
| Select a number   | `contact.pick`                                                                                    | `*-contacts`                  | picker              | handler      |
| Contacts          | `contacts.read`, `contact.create`, `contact.update`, `contact.delete`                             | `*-contacts`                  | yes                 | yes          |
| Media picker      | `media.pick`                                                                                      | `*-photos`                    | yes                 | yes          |
| Save an image     | `photo.save`                                                                                      | `*-photos`                    | add only            | 10+          |
| Photos, videos    | `photos.read`, `albums.read`, `photo.fetch`                                                       | `*-photos`                    | yes                 | 9+           |
| Location          | `location.read`                                                                                   | `*-location`                  | yes                 | yes          |
| Apple Maps        | `maps.search`, `maps.route`                                                                       | `ios-location`                | yes                 | no           |
| Map handoff       | `maps.open`                                                                                       | `*-location`                  | yes                 | yes          |
| Mail              | `mail.compose`                                                                                    | `*-mail`                      | yes                 | yes          |
| Copy text         | `clipboard.write`                                                                                 | `*-clipboard`                 | yes                 | yes          |
| Open a number     | `phone.dial`                                                                                      | `*-dial`                      | yes                 | yes          |
| Open HTTPS        | `browser.open`                                                                                    | `*-browser`                   | yes                 | yes          |
| Print a PDF       | `print.pdf`                                                                                       | `*-print`                     | yes                 | yes          |
| Print jobs        | `print.jobs`, `print.cancel`                                                                      | `android-print`               | no                  | yes          |
| Apple Health      | `health.steps`, `health.summary`                                                                  | `ios-health`                  | signed              | no           |
| Health Connect    | `health.steps`, `health.summary`                                                                  | `android-health`              | no                  | 14+          |
| NFC tag reading   | `nfc.read`                                                                                        | `*-nfc-reader`                | signed              | if available |
| NFC tag writing   | `nfcTag.status`, `nfcTag.write`                                                                   | `android-nfc`                 | no                  | if available |
| Reading List      | `readingList.add`                                                                                 | `ios-reading-list`            | yes                 | no           |
| Document scanner  | `document.scan`                                                                                   | `ios-document-scanner`        | yes                 | no           |
| Translation       | `text.translate`                                                                                  | `ios-translation`             | 18+                 | no           |
| Device status     | `status.read`                                                                                     | `*-device-actions`            | yes                 | yes          |
| Permission state  | `access.read`                                                                                     | `*-device-actions`            | yes                 | yes          |
| Additional access | `access.expand`                                                                                   | `android-device-actions`      | no                  | yes          |
| Personal controls | `access.request`, `access.minimum`, `access.select`, `scope.read`, `scope.write`, `accesses.read` | `*-device-actions`            | yes                 | yes          |
| Scheduled notice  | `notification.schedule`                                                                           | `ios-scheduled-notifications` | yes                 | no           |
| Scheduled notice  | `notification.schedule`                                                                           | `android-alarms`              | no                  | yes          |
| System timer      | `timer.start`                                                                                     | `android-alarms`              | no                  | yes          |
| Manage alarms     | `alarms.read`, `alarm.cancel`                                                                     | `android-alarms`              | no                  | yes          |
| Reminders         | `reminders.read`, `reminder.create`, `reminder.complete`, `reminder.location`                     | `reminders`                   | yes                 | no           |
| Compose a text    | `sms.compose`                                                                                     | `*-sms`                       | messaging available | handler      |
| Text messages     | `sms.read`, `mms.read`                                                                            | `android-sms`                 | no                  | yes          |
| Call history      | `calls.read`                                                                                      | `calls`                       | no                  | yes          |
| Others' notices   | `systemNotifications.read`                                                                        | `notification-access`         | no                  | yes          |
| New arrivals      | `signals.read`                                                                                    | `android-signals`             | no                  | yes          |
| Weather           | `weather.read`                                                                                    | `weather`                     | yes                 | no           |
| Wi-Fi name        | `wifi.read`                                                                                       | `*-wifi-info`                 | signed              | yes          |
| Wi-Fi path        | `wifiNetwork.status`, `wifiNetwork.join`                                                          | `ios-wifi`                    | see below           | no           |
| Wi-Fi setup       | `wifiSetup.status`, `wifiSetup.settings`, `wifiSetup.save`                                        | `android-wifi`                | no                  | see below    |
| Home devices      | `home.read`, `home.set`                                                                           | `home`                        | yes                 | no           |
| App usage         | `usage.read`                                                                                      | `app-usage`                   | no                  | yes          |
| Daily threshold   | `screenTime.status`, `screenTime.configure`, `screenTime.stop`                                    | `ios-screen-time`             | signed              | no           |
| Assistant         | `assistant.status`, `assistant.request`, `assistant.settings`, `assistant.take`                   | `android-assistant`           | no                  | if available |
| Magnification     | `magnifier.status`, `magnifier.settings`, `magnifier.set`, `magnifier.reset`                      | `*-accessibility`             | no                  | opt-in       |
| Capture policy    | `devicePolicy.status`, `devicePolicy.capture`                                                     | `*-device-policy`             | no                  | managed      |
| Paired Bluetooth  | `bluetooth.read`                                                                                  | `android-bluetooth`           | no                  | yes          |
| Nearby Bluetooth  | `bluetooth.pick`                                                                                  | `*-bluetooth`                 | yes                 | Android 12+  |
| BLE battery       | `ble.status`, `ble.battery`                                                                       | `android-bluetooth-le`        | no                  | Android 12+  |
| Steps             | `steps.read`                                                                                      | `motion`                      | yes                 | no           |
| Music library     | `music.read`                                                                                      | `*-music`                     | yes                 | yes          |
| Music playback    | `music.status`, `music.control`                                                                   | `ios-music`                   | yes                 | no           |
| Files             | `file.pick`, `file.export`, `files.export`                                                        | `*-files`                     | yes                 | yes          |
| Folders           | `folder.grant`, `folders.read`, `folder.list`, `folder.fetch`, `folder.revoke`                    | `*-files`                     | yes                 | yes          |
| Sharing           | `file.share`, `share.text`, `share.receive`                                                       | `*-share`                     | yes                 | yes          |
| System settings   | `settings.read`, `settings.set`                                                                   | `*-phone-settings`            | yes                 | yes          |
| Settings pages    | `settings.open`                                                                                   | `android-phone-settings`      | no                  | yes          |
| Camera            | `camera.capture`                                                                                  | `*-camera`                    | yes                 | yes          |
| Recording         | `audio.record`, `screen.record`                                                                   | `*-recording`                 | yes                 | yes          |
| Speech            | `speech.speak`, `speech.recognize`                                                                | `*-speech`                    | yes                 | yes          |
| Pending notices   | `notifications.read`, `notification.cancel`                                                       | `*-notifications`             | yes                 | yes          |
| Temporary copies  | `provider.publish`, `provider.list`, `provider.remove`                                            | `*-provider`                  | extension           | 8+           |
| Focus status      | `focus.read`                                                                                      | `ios-focus`                   | yes                 | no           |
| Shortcuts         | `shortcut.run`                                                                                    | `ios-shortcuts`               | yes                 | no           |
| KeeCo alarms      | `appAlarms.read`, `appAlarm.cancel`                                                               | `ios-alarms`                  | 26+                 | no           |
| Downloads         | `downloads.open`, `downloads.save` (save on Android 10+)                                          | `android-downloads`           | no                  | yes          |
| Download jobs     | `downloads.start`, `downloads.list`, `downloads.cancel`                                           | `android-downloads`           | no                  | 10+          |
| Launch an app     | `app.open`                                                                                        | `android-apps`                | no                  | yes          |
| Clock handoff     | `clock.alarm`                                                                                     | `android-clock`               | no                  | yes          |
| Notes handoff     | `note.create`                                                                                     | `android-notes`               | no                  | yes          |
| Map search        | `maps.lookup`                                                                                     | `android-maps`                | no                  | yes          |
| Playback          | `mediaSessions.read`, `media.control`                                                             | `android-media`               | no                  | yes          |
| System search     | `systemSearch.status`, `systemSearch.set`                                                         | `ios-launcher`                | yes                 | no           |
| Launcher          | `launcher.status`, `shortcut.pin`, `widget.pin`, `tile.add`                                       | `android-launcher`            | no                  | if available |
| Step counter      | `steps.counter`                                                                                   | `android-steps`               | no                  | yes          |
| USB accessories   | `usb.read`, `usb.pick`                                                                            | `android-usb`                 | no                  | yes          |

`*` means `ios` or `android`. A phone advertises only the actions its native
host supports. For example, Android requires a compatible maps app for a
handoff and Health Connect on Android 14 or later for a health query.
Camera captures and recordings return one attachment of at most 16 MiB.
Audio and screen recordings have a 60-second limit. On iOS, screen recording
captures KeeCo. On Android, the system asks which content to record.

The composer lists the available sources in the attachment menu. Native builds
use the enabled camera plugin for photos and videos. The menu also offers up
to 60 seconds of audio, a 15-second screen recording and PDF scanning where
available. Manual captures go to the current draft and do not send a message.

### Home screen and system search

The local owner can open the camera, photo picker or file picker from
a system entry. The entry carries a fixed destination only. KeeCo checks
the active owner, opens the new conversation draft and asks the enabled
camera, photos or files plugin to run the corresponding system UI.
Only confirmed attachments join the draft. A tap grants no permission
and sends no message. Leaving the page or switching accounts discards
any pending request.

On iOS, use the system search plugin to add or remove four public
settings links and three draft actions in Core Spotlight. The plugin
reports the last accepted preference. Search results can take time to
appear. An existing four-link setup stays unchanged until the owner
confirms the upgrade. No private items are indexed. On iOS 16 and later,
Siri can also open these destinations and manage the search preference.
Adding entries through Siri requires the system search plugin to be active
in the current KeeCo session. Open KeeCo first if necessary. Removing
entries remains available when the plugin is stopped.
The home widget and Control Center entries require the KeeCoAlarm
extension. Ordinary requests never need a user-created shortcut.

On Android 8 and later, `launcher.status` reads the pinned KeeCo
destinations and widget count. `shortcut.pin` and, on Android 13 and
later, `tile.add` accept an optional `destination` of `photo`, `photos` or
`file`. Omit it to open KeeCo. `widget.pin` takes no arguments. The system
decides whether to allow placement. A shortcut or widget receipt of
`opened` confirms the request only. Refresh to check actual placement.
A system callback can distinguish a newly added tile from one that was already present. The launcher status
cannot verify tile placement.

### Health queries

Open the enabled health plugin as the local owner to view one metric for
today, yesterday or the past seven days. The phone asks for confirmation
each time, including when the system already allows access. Source names
(or Android package IDs) are optional and off by default. Local results
stay out of the conversation and clear when the page is hidden. A task
request identifies the task and model as possible recipients before the
query. The access log records the time range, metric, whether sources were
requested and the outcome. It omits readings and source identities.

`health.steps` requests the system's aggregate for the selected interval.
Keep a returned zero distinct from a missing value. An empty result says
nothing about HealthKit read permission. Do not add source totals or use
the Android steps-since-boot sensor for a daily total. `health.summary`
reads average heart rate, latest weight, sleep duration or workout duration
for one interval. Each request is limited to seven days. In Health Connect,
use App permissions to restore a denied read for KeeCo.

### Personal system integrations

Open the plugin on the phone to configure it. The person must grant system
access separately. The [personal plugins](../../packages/contracts/src/mobile-device.ts)
expose no tools to a model. The host verifies the local account and installation
before a change. Recent access records outcomes without the selected content
and skips status refreshes.

On an NFC-capable Android device, open the NFC tag writer and turn on NFC
in Android settings if needed. Enter text or an HTTPS link on the phone.
Hold a writable NDEF tag against the phone, check the size and whether the
write replaces existing records, then confirm. KeeCo rechecks the connected
tag and its prior message before writing. It neither formats nor locks tags.
Only a matching NDEF message read back over the same connection confirms
success. History keeps the type, serialized byte count, replacement flag
and verification result. If interrupted after confirmation, read the original
tag before trying again. No automatic retry occurs. The separate `nfc.read`
operation does not grant write access.

On Android 10 or later, choose the default phone, SMS and call screening
apps independently. The phone and SMS plugins check their roles after the
system picker closes and display the current permissions. Use the dial pad
or inbox on the device to call or send a text. A handoff to the inbox gives
KeeCo's chat no access to the message. Check sending and delivery separately
in the conversation. To stop receiving calls or messages through KeeCo,
choose another default in Android settings. The OS continues to route these
events to its default app after sign-out or plugin deactivation.

The optional Android 14+ magnification build (`acceptanceMagnifier` or
`magnifierRelease`) controls system magnification. Read the disclosure in the
plugin, then turn on KeeCo Screen Magnification in Accessibility. Choose a
scale on the phone and confirm. Use two fingers to pan a magnified screen.
KeeCo can restore only a magnification it still controls in this session.
Disable the service in Accessibility. The service requests no window content
or gestures. Review [Google Play's declaration requirements](https://support.google.com/googleplay/android-developer/answer/10964491)
before distribution.

The Android 11+ managed build (`acceptanceManaged` or `managedRelease`) exposes
screen capture policy only when its administrator already owns the device or
the current work profile. Review the scope and verify your screen lock for
each change. Device policy persists across sign-out and plugin deactivation.
Removing this component's restriction leaves other restrictions in effect.
The standard app includes neither management nor magnification services.

The managed build omits the APK installer plugin. On other Android builds,
the installer checks access for this installation source. Select a
single APK and confirm the package in Android. Check the job result before
retrying. Opening the confirmation screen does not establish success.

On iPhone, [cellular dialing](ios/App/Dialer/README.md) and
[carrier messaging](ios/App/Carrier/README.md) require separate signed builds.
The standard app omits these controls. The regular dial and message composer
actions work without selecting KeeCo as a default app.

On iOS 16 or later, enter a daily threshold of 1 to 1,439 minutes. Grant
[individual access](https://developer.apple.com/videos/play/wwdc2022/110336/)
and choose items in Apple's picker. The app checks the registered schedule and
event before replacing a previous plan. KeeCo reports counts, minutes and
whether the threshold was reached today. A local alert also needs notification
access. Stopping the plan keeps system authorization. The main app and monitor
extension need [Family Controls](https://developer.apple.com/documentation/familycontrols/requesting-the-family-controls-entitlement)
and a shared app group. Builds without the monitor omit these controls.

On Android 10 or later, choose KeeCo in the default assistant settings. The app
checks the [role](https://developer.android.com/reference/android/app/role/RoleManager)
on return. A system [assist request](https://developer.android.com/reference/android/content/Intent#ACTION_ASSIST)
opens a local choice. The app identifier and any text offered by the foreground
app are both unselected. Only the approved selection, up to 2,000 UTF-16 code
units, can enter the personal home draft. An unclaimed selection expires in
memory after two minutes. Sending requires a separate action.

Android can grant SMS and call log permissions with a default app role.
KeeCo pauses collection from those two sources while it is the assistant,
phone or SMS app, when it detects extra grants from call screening, or when
it cannot verify the roles. Collection resumes from the current time.
Manual reads still require their own confirmation. Disabling the plugin stops
handling requests in KeeCo. Change the default assistant in Android settings
to remove the system role.

### Confirmation and access

For operations requiring confirmation, KeeCo follows these steps.

1. The app shows the query filters or the proposed change for confirmation.
   `photo.fetch` previews the photo or a video frame. Deletion or completion
   shows the affected item.
2. The system may ask for permission on first use.
3. If the system denies access, open the plugin's system permissions or
   device settings to review access.

`status.read`, `settings.read`, `access.read`, `folders.read` and `signals.read`
run without a separate confirmation dialog. Personal results still require
model authorization. Device status omits disk capacity and audio route names.

For operations listed in `mobileDeviceApprovable`, the host can pass the
person's approval of the exact call to the device. iOS still asks for system
permission and shows targets that only the device can identify.

For a direct user request, a bound agent can query calendar events, calendar
names and accounts, contacts, photo metadata, albums and iOS reminders within
the task and OS permissions. The trusted host checks the live session, model,
plugin and call, then compares the requested operation and filters with the
user's request. A count-only photo request cannot retrieve individual records.
If the scope is unclear the device still asks for review. The OS may prompt on
first use. Limited access stays limited. A receipt with `source.agentRead`
identifies this route. Only an explicit decision on the exact call can set
`approvedInKeeCo`. The web interface cannot supply either authorization.

Each page returns at most 100 records, with 50 by default. The limit controls
page size. Continue in the same run with the returned `cursor` and unchanged
filters. Each page is audited. Opening a file or photo needs separate approval.
Calendar and usage reads span at most 31 days, steps 7 days. Records carry a
`ref`. A photo `ref` is an opaque token minted by
a confirmed `photos.read` and lasts until the app exits; the library's own
identifier stays native. Photo and video listings omit capture coordinates.
`photo.fetch` returns a JPEG up to 2048 pixels on its
long edge without the original metadata, or a video up to 16 MiB. iOS uses the
current version and declines edited videos if it cannot verify which version
to use. Android rechecks the selected media before import. A limited grant
exposes only the items the person allowed.

The person bounds what a domain may read on the plugin's page: how far back
messages and call history go, service numbers only for messages, which
calendars, approximate or precise location, and which apps' notifications.
`mobileDeviceScopes` in the device contract defines the scopes and their
defaults: messages and calls 30 days, messages from service numbers only,
approximate location, all calendars, and no app's notifications. The service
filter accepts only selected short codes and 106 service-number formats.
A match does not authenticate the sender. Unknown addresses and group MMS
are excluded in that mode. Until the person adds an app, `systemNotifications.read` ends as `outside_scope`.
The trusted host stores the scope per account and narrows every query to it
before the native side runs; a caller's own conditions can only narrow further,
and no tool changes a scope. The same page shows each system permission the
plugin needs and raises its prompt, or opens its settings page, when the person
taps. Choosing zero calendars returns no events. For approximate location,
the phone rounds coordinates before looking up a place. Changing the scope
invalidates reads in progress. Expand the change in Recent access to see
the previous and current limits. Receipts use counts for selections. Calendar
and notification reads also bind to an account-specific selection version.
Changing a selection invalidates earlier results even if restored later.

The trusted host checks MMS subjects, message bodies and notification titles
and text together. Suspected verification messages keep only their metadata
and masked fields with `redacted` set. The phone's "copy code" action reads
that message again and copies the code locally. The copy action returns no
code to the page or the run.

The phone uses `ios-files` and `ios-share` on iOS, or `android-files` and
`android-share` on Android. Each plugin can be stopped independently.
When upgrading, KeeCo keeps the old installation records. A stop on the former
`folders` plugin keeps the new file plugin disabled. A stop on a version of
`device-actions` that handled files and sharing keeps both replacements disabled.
Each replacement gets its own installation and permission checks.

`file.pick` and `media.pick` import up to eight items per selection (16 MiB
combined). Only the selected copies are imported. `file.export` saves one
copy up to 16 MiB at a location the person chooses.

To save a batch, open the add menu in a local draft with two to eight ready
attachments and choose the export action. `files.export` accepts one
`attachmentId` and one to seven distinct `additionalAttachmentIds`. Each
attachment must be nonempty. The combined limit is 16 MiB. KeeCo checks
each attachment and opens the system picker once. The selection is only
for this export. It does not change saved folder grants or send the draft.
The expanded file plugin requires renewed approval on upgrade.

Check the number of confirmed copies in Recent access. A complete export
requires `exported` to equal `total`. If the result is `file_export_incomplete`,
check the destination before saving again. An interrupted write can leave
copies at the destination even when there is no verified count.

`provider.publish` offers an approved, read-only attachment copy in the system
file picker until the session expires or ten minutes pass, whichever comes
first. Android permits one open. iOS may fetch the copy more than once.
Withdrawal stops further access through KeeCo. A receiving app may retain
what it already read.

On Android 10 or later, `downloads.save` saves an attachment in Downloads.
For a public HTTPS link, `downloads.start` shows the full address and file
name for confirmation. It uses JobScheduler and writes up to 128 MiB to
`Downloads/KeeCo` through MediaStore. Credentials, query strings, fragments,
redirects and private network addresses are refused. The download may use
mobile data. Signing out, stopping the plugin or losing the active session
interrupts unfinished transfers. The app does not persist the source URL in
the job ledger or retry interrupted transfers. Saved files remain on the phone.

An iOS host can advertise `multiMail` and `multiPrint` independently.
Each flag allows up to eight distinct, nonempty authorized attachments in the
corresponding editor or print panel (16 MiB total). The first ID goes in
`attachmentId` and the remaining IDs in `additionalAttachmentIds`, in order.
Other hosts accept one file. The person sends mail or saves a draft.

`ios-print` and `android-print` open the system print panel for PDF files.
A stop on a version of `device-actions` that included printing also disables
the replacement on upgrade. Submission does not confirm physical output.

On Android, use `downloads.list` or `print.jobs` to check the last 50 jobs of
that kind submitted through KeeCo by the current account on this device.
Pass a job's `ref` to check one of up to 100 retained entries or to request
cancellation. The phone shows the target for confirmation. Check again after
`cancel_requested`. Only `cancelled` confirms cancellation. An unavailable
print job has no verified outcome.

Only the system folder picker grants read access to a directory. iOS keeps a
bookmark and Android keeps a read-only document tree grant on that device.
Grants belong to the account that selected the folder. Each account must choose
the directory separately, including folders saved without an account. Signing
out or stopping the file plugin invalidates pending requests. A later sign-in
can use the same account's saved grants.
`folder.list` and `folder.fetch` use paths relative to the selected directory.
`folder.revoke` ends access through that grant. Previously imported attachments
remain in KeeCo.

To receive new items, enable Android New Arrivals (`android-signals`) and the
source plugin. Turn on the subscription on the messages, call history or
notifications page. All three switches start off. For notifications, also
choose the apps. You can turn off a saved subscription even while the inbox
plugin is disabled.

While KeeCo is running and signed in, the host checks the subscriptions about
once a minute. It masks verification codes and queues new items on this phone.
`signals.read` removes items from the inbox when read. Task history can retain
the content used by the task. Reopening a result in that task requires the
original source grants and a live session. Disabling a source, revoking
permission or narrowing a subscription discards affected pending items. A new
system grant starts a fresh collection. The original messages and call history
stay on the phone. Recent access shows the sources and counts, without content.

`mobileDeviceSensitivity` in the device contract gives each read a level. A
result carries it as `sensitivity`, and `trust: external` when the content was
written by someone else. On the "Phone data" settings page the person can name
the models that may receive L2 data; a run on another model then gets
`model_not_allowed`. Unconfigured accounts and empty selections allow no
model to receive L2 data. Previously saved choices, including an explicit
choice to allow all models, still apply. Settings and local weather are L2
because they can include Focus status or a place name. The same page lists
each data plugin with its state and the latest reads: action, time and count,
never content.

`file.share` and `share.text` open the system share sheet. On hosts reporting
`multiShare`, `file.share` takes the first `attachmentId` and up to seven
`additionalAttachmentIds` in order (16 MiB combined). The receipt counts
files offered to the sheet. Android can also return `outcome: selected`
without disclosing the target. This does not confirm delivery to a recipient.
`share.receive` takes text and up to eight files (16 MiB combined) from
another app into a local draft. The person must confirm before importing into
a remote draft, because its attachments upload to the remote device. Neither
path sends the message. Pending items expire after ten minutes or at session
expiry, whichever comes first. Android keeps them in memory. On iOS the
person opens KeeCo to collect items saved by its share extension in the
App Group container. Without the shared container this action is unavailable.
A first share can open KeeCo before the sharing plugin is installed. Only an
active installation can import it. Disabling or removing the plugin clears
pending items and blocks new transfers across restarts until reactivation.
The local composer offers batch sharing for two to eight ready attachments.
Sharing passes only those files to the system and keeps the draft intact.
An interrupted import resumes with the remaining files in the current draft.
A retry of an attachment detail query requires the same signed-in session and
an explicit refusal before dispatch.

A draft can contain an image, recording, PDF or document before a model is
chosen. The attachment status describes local preparation. Sending still
depends on the model's supported input types. Compatible routes carry original
PDF bytes up to the mobile attachment limit, independently of the text budget.
Text and JSON are decoded locally. DOCX, PPTX and XLSX use the documents plugin.
The session can request further ranges of the extracted text through
`session.attachment.read`. A read requires a matching session input, file ID
and content digest. The host verifies the owner, device, current run and
`files.read` authorization again. Incomplete extraction stays marked partial.

`weather.read` uses WeatherKit and returns the attribution Apple requires
alongside the data. `wifi.read` gives the network name only when the system
makes it visible. On iOS it needs Access Wi-Fi Information and uses an existing
precise location grant. Missing names do not establish disconnection.

The Wi-Fi setup and battery operations are manual controls in plugin details.
Their inputs are empty. The native form alone handles the network name and
password. Keep the plugin enabled for the same account and installation
throughout the request. Status checks create no history entries.

- iOS checks for a Wi-Fi path without requesting location. For temporary
  connections the device build uses `KEECO_APP_ENTITLEMENTS=WiFi/App.entitlements`
  with Hotspot Configuration and Access Wi-Fi Information in its provisioning
  profile. Other builds expose only status in this plugin. `joinOnce` is for a
  password-protected personal network. A submitted request and a report of
  an existing association both require separate verification of the target.
- Android reports the default network and its internet validation. The
  system panel is a handoff. On Android 11+ a compatible system settings
  activity can save or update a personal network. Receipts distinguish
  saved and existing networks from the connection check. Matching a name
  requires a separate opt-in and an existing precise location grant.
- On Android 12+ the foreground LE picker needs SCAN and returns one selected
  advertisement's name and signal strength. Reading the battery needs CONNECT.
  Choose a paired LE device and confirm the connection. The plugin reads
  the standard Battery Level characteristic, closes GATT and clears the
  result when the page is hidden. No names or readings enter the receipt.

`home.set` switches lights, switches, outlets and fans or sets a light's
brightness. It always asks for confirmation on the device. Locks,
thermostats, sensors and characteristics without read and write access
return `home_unsupported`. If a change may have been applied only partly,
check the device state before retrying.

On Android, the USB plugin offers a personal `usb.pick` control. After the
person selects an attached device, it shows the vendor ID, product ID, device
class and up to 32 interfaces. It never opens a transfer channel. These details
stay out of the receipt. The agent can only use the existing `usb.read` list.
The Bluetooth LE plugin displays battery percentages in device order, without
assigning a side to an earbud.

Settings use the closed `mobileSettings` catalogue in the device contract. An
agent names a setting only by a catalogue key. `settings.set` returns the
measured values before and after the request. On Android, a setting that needs
manual adjustment returns `settings_panel_required`. Use `settings.open` to
visit the page. The receipt may include a reading on return. It cannot
identify who made a change. For Do Not Disturb, `ownRule` describes the KeeCo
rule and `filter` describes effective system policy across all rules.

- iOS reads brightness, dark mode, media volume, Low Power Mode and the
  Focus status that the person shares. Only brightness can be changed.
- Android changes brightness, screen timeout, the three volumes, ringer mode and
  Do Not Disturb. Brightness and screen timeout need the "modify system
  settings" special access, ringer mode and Do Not Disturb the Do Not Disturb
  access; without it the action shows the shortcut to that settings page and
  ends as `permission_denied`.
- With Shizuku installed, running and authorized, Android also switches Wi-Fi,
  Bluetooth, mobile data, airplane mode, battery saver and dark mode. Phone
  settings shares the device information connection. Each change requires
  confirmation on the phone and can interrupt network access.

An agent on a host that serves `calendar.read` gets that tool in place of
`calendar.list`. On iOS, `maps.search` sends a place name or address to Apple
Maps and returns up to five matches. Clarify ambiguous destinations before
using a match for directions. `maps.route` rounds the origin to two decimal places
before estimating distance and travel time when approximate location is enabled.
`maps.open` hands directions to Apple Maps.

### Native edits and confirmation

`event.update` edits a single writable calendar event. Supply the returned
reference and just the fields to change. Rescheduling requires both endpoints.
`contact.update` can change the organization or append a number or email
address without replacing the person's existing numbers or addresses. Both
actions show the current record and the proposed changes on the phone. A stale
or ambiguous target must be resolved again. Use the reference returned after
the edit for subsequent operations.

An approval covering the entire request can replace the app confirmation
for that call only. The OS still controls its permissions and pickers. Device
actions that resolve a target by reference require review on the phone.

### Music and playback

On iOS, `music.status` checks the system Music player without returning track
metadata. Grant Media & Apple Music access on the phone. Use `music.read`
for a library reference before playing or queuing a specific track. On
Android, enable notification access and use `mediaSessions.read` to identify
a single active session for the selected app. Review the player and command
on the phone. The host sends each approved command once.

A completed control request includes `outcome`. Only `confirmed` establishes
the requested playback state, or a changed track for next and previous.
For a specific song, playback must match that song. Adding to the queue,
a missing baseline or an inconclusive observation can yield `submitted`.
An early release may report `opened`. Neither outcome proves the change.
Check the player before retrying. History omits track identifiers, song
titles and the Android package name.

### System clocks

On Android, `clock.alarm` and `timer.start` ask a compatible Clock app to
handle the request. The receiver may save an alarm or start counting immediately. The result `opened` confirms the handoff only. Check the
alarm or timer in Clock. The host does not retry automatically.

On iOS, the host does not expose a system Clock write. [AlarmKit](https://developer.apple.com/documentation/alarmkit)
addresses the app's own alarms. Existing KeeCo alarms can be reviewed or
cancelled on supported devices. Ordinary clock requests do not create KeeCo
alarms, schedule notifications or launch Shortcuts. Only an explicit request
to run a named shortcut can use `shortcut.run`.

Scheduled notifications are separate. Each platform's notifications plugin
manages only pending notices scheduled by this account on the current device.

### Platform differences

- On iOS, KeeCo cannot read SMS, call history, other apps' notifications or app
  usage. The scanner, translation and Bluetooth picker require a physical device.
- Android has no system weather source and no common home-device API.
- On Android, only old KeeCo alarms can be listed and cancelled by reference.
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

The standard iOS app carries `ios/App/App/App.entitlements` and two extensions,
`KeeCoShare` (share sheet) and `KeeCoAlarm` (widgets, controls and countdowns).
The optional `KeeCoProvider` target requires a separately signed and embedded
File Provider extension with the same App Group. The standard build omits
the provider actions.
Before a device or TestFlight build signs, the App ID needs App Groups
(`group.cn.ac.keeco`, also on the share extension), HomeKit, Access Wi-Fi
Information, WeatherKit and Communication Notifications, and the two extension
App IDs `ac.cn.tlaic.keeco.share` and `ac.cn.tlaic.keeco.alarm` must exist.

The default signing configuration omits HealthKit and NFC. Use
`KEECO_APP_ENTITLEMENTS=Health/App.entitlements` with a profile that
includes HealthKit to enable the two read-only Apple Health actions. The
build selects `KEECO_HEALTHKIT` automatically. For the isolated NativeTests
simulator target use `KEECO_SIM_ENTITLEMENTS=Health/Simulator.entitlements`.
Only enable `KEECO_NFC` with the matching signed capability. NFC reads only
NDEF text and URLs.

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
`device.describe`. iOS uses add-only Photos authorization.
On iOS 17+, `calendar.create` opens the EventKitUI editor
without requesting calendar read access. Direct `event.create` can use write-only
access. Older iOS versions require legacy EventKit authorization.

On iPhone, `event.create`, `reminder.create` and `reminder.location` accept
`chooseOnDevice: true` to select a destination on the phone. An approved call
without this option uses the system default once. With full access, timed
events and timed reminders support seven daily or four weekly occurrences
in the on-device review. Write-only access allows the system calendar chooser
but prevents readback. If a save cannot be verified, check the system app
before retrying.

On Android, `event.create` requires calendar read and write access. Hosts
advertising `calendarChooser` also accept `chooseOnDevice: true`. With multiple
writable calendars, review the account and calendar on the phone before
saving. KeeCo checks the target again and reads the saved event back. An
unavailable calendar or editor never causes a switch to a different action.
For all-day writes on either platform, supply local midnight timestamps,
including the offset, with an exclusive end date (one to 31 calendar days).
The review shows those dates without converting them to another time zone.

A phone without a usable messaging editor omits `sms.compose`. On iOS, the
composer can report cancellation, submission or failure. Android reports only
handoff to the messaging app. Neither verifies delivery. Disabling a source
plugin also prevents its queued data from being returned by `signals.read`.

File parsing/analysis still depends on the existing artifact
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

The app checks at startup and on returning to the foreground after six hours.
Settings → About lets users check manually, skip a release or restore reminders.
The native version and build are compared against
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

The app and share extension declare file metadata access in their containers
(`C617.1`) and for user-selected files (`3B52.1`). The app also declares private
preferences (`CA92.1`) and elapsed time for peer rate limits (`35F9.1`).
SDKs retain their own manifests. This is not a substitute for App Store Connect's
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
