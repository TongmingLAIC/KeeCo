package ac.cn.tlaic.keeco

import android.accessibilityservice.AccessibilityService
import android.app.NotificationManager
import android.app.UiAutomation
import android.content.pm.PackageManager
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Requires a dedicated emulator or the separate acceptance app. No model or private content reads. */
@RunWith(AndroidJUnit4::class)
class DeviceFacilitiesInstrumentedTest {
    private fun awaitCondition(check: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 15000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (check()) return
            SystemClock.sleep(100)
        }
        assertTrue("Native UI did not converge", check())
    }

    @Test
    fun systemPickersAndCalendarConfirmationCanBeCancelled() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        val targetPackage = InstrumentationRegistry.getInstrumentation().targetContext.packageName
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val native = KeecoDeviceFacilities()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            try {
                for (action in listOf("media.pick", "file.pick", "contact.pick", "calendar.list")) {
                    awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                    val input = JSONObject()
                    if (action == "calendar.list") input.put("startMs", 1793174400000L).put("endMs", 1793178000000L)
                    val started = JSONObject(native.call("start", JSONObject().put("action", action).put("input", input).toString()))
                    val id = started.getInt("value")
                    val payload = JSONObject().put("id", id).toString()
                    if (action == "calendar.list") {
                        awaitCondition { automation.rootInActiveWindow?.findAccessibilityNodeInfosByText("查询手机日历")?.isNotEmpty() == true }
                    } else {
                        awaitCondition {
                            val name = automation.rootInActiveWindow?.packageName?.toString()
                            name != null && name != targetPackage
                        }
                    }
                    assertEquals("pending", JSONObject(native.call("poll", payload)).getJSONObject("value").getString("status"))
                    // Close the actual system UI, including optional first-use tips.
                    repeat(4) {
                        if (JSONObject(native.call("poll", payload)).getJSONObject("value").optString("status") == "pending") {
                            automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                            SystemClock.sleep(400)
                        }
                    }
                    awaitCondition { JSONObject(native.call("poll", payload)).getJSONObject("value").optString("status") == "cancelled" }
                    native.call("release", payload)
                    assertTrue(JSONObject(native.call("poll", payload)).has("error"))
                }
            } finally {
                native.call("close", "{}")
            }
        }
    }

    private fun poll(native: KeecoDeviceFacilities, id: Int) = JSONObject(native.call("poll", JSONObject().put("id", id).toString())).getJSONObject("value")
    private fun start(native: KeecoDeviceFacilities, action: String, input: JSONObject, approved: Boolean = false) =
        JSONObject(native.call("start", JSONObject().put("action", action).put("input", input).apply { if (approved) put("approved", true) }.toString())).getInt("value")

    /** Presses the named button of KeeCo's own dialog, or one of the system's permission prompt. */
    private fun settle(native: KeecoDeviceFacilities, automation: UiAutomation, id: Int, vararg buttons: String): JSONObject {
        val deadline = SystemClock.elapsedRealtime() + 40000
        while (true) {
            val result = poll(native, id)
            if (result.getString("status") != "pending") return result
            assertTrue("Device job did not settle", SystemClock.elapsedRealtime() < deadline)
            val root = automation.rootInActiveWindow
            val button = buttons.firstNotNullOfOrNull { name ->
                (if (name.startsWith("permission_")) root?.findAccessibilityNodeInfosByViewId("com.android.permissioncontroller:id/$name") else root?.findAccessibilityNodeInfosByText(name))
                    ?.firstNotNullOfOrNull { found -> generateSequence(found) { it.parent }.take(4).firstOrNull { it.isClickable } }
            }
            button?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            SystemClock.sleep(300)
        }
    }
    private val allow = arrayOf("继续", "permission_allow_button", "permission_allow_foreground_only_button", "permission_allow_all_button")
    private fun records(result: JSONObject): JSONArray { assertEquals(result.toString(), "completed", result.getString("status")); return result.getJSONArray("records") }

    /** Runs only on an emulator seeded as the mobile README describes. Model-free; every read goes
     *  through the real confirmation, the real permission prompt and the real system provider. */
    @Test
    fun confirmedReadsAskThePersonAndReturnBoundedPages() {
        val arguments = InstrumentationRegistry.getArguments()
        assumeTrue(arguments.getString("isolatedDevice") == "1" && arguments.getString("deviceData") == "1")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val native = KeecoDeviceFacilities()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            fun run(action: String, input: JSONObject = JSONObject(), buttons: Array<String> = allow, use: (Int) -> Unit = {}): JSONObject {
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val id = start(native, action, input)
                val result = settle(native, automation, id, *buttons)
                if (result.getString("status") == "completed") use(id)
                native.call("release", JSONObject().put("id", id).toString())
                return result
            }
            try {
                val described = JSONObject(native.call("describe", "{}")).getJSONObject("value").getJSONArray("actions").toString()
                for (action in listOf("contacts.read", "calendar.read", "photos.read", "photo.fetch", "status.read", "location.read", "alarm.set", "notification.schedule", "sms.read", "calls.read", "systemNotifications.read", "settings.read", "settings.set", "settings.open",
                    "albums.read", "calendars.read", "event.create", "event.delete", "contact.create", "contact.delete", "usage.read", "mms.read", "bluetooth.read", "music.read", "folder.grant", "folders.read", "folder.list", "folder.fetch", "folder.revoke",
                    "timer.start", "alarms.read", "alarm.cancel", "access.read", "access.request", "code.copy", "share.receive", "apps.read", "wifi.read", "signals.pull"))
                    assertTrue(action, described.contains("\"$action\""))

                val status = run("status.read")
                assertEquals("completed", status.getString("status"))
                assertTrue(status.getJSONObject("data").getString("system").startsWith("Android "))

                // The first refusal in the system prompt is final for that attempt; the next attempt asks again.
                if (context.checkSelfPermission(android.Manifest.permission.READ_CALL_LOG) != PackageManager.PERMISSION_GRANTED) {
                    val refused = run("calls.read", JSONObject().put("limit", 10), arrayOf("继续", "permission_deny_button"))
                    assertEquals("failed", refused.getString("status")); assertEquals("permission_denied", refused.getString("code"))
                }
                val calls = records(run("calls.read", JSONObject().put("limit", 10)))
                assertTrue(calls.toString(), calls.length() > 0 && calls.getJSONObject(0).getString("number").contains("13800138000"))

                val messages = run("sms.read", JSONObject().put("limit", 1))
                assertEquals(1, records(messages).length())
                assertTrue(messages.toString(), messages.getJSONArray("records").getJSONObject(0).getString("body").contains("KeeCo"))
                assertEquals("1", messages.getString("cursor"))
                val second = run("sms.read", JSONObject().put("limit", 1).put("cursor", "1"))
                assertEquals(1, records(second).length()); assertTrue(!second.has("cursor"))
                assertEquals("10690000", records(run("sms.read", JSONObject().put("limit", 10).put("number", "1069"))).getJSONObject(0).getString("number"))
                assertEquals(0, records(run("sms.read", JSONObject().put("limit", 10).put("number", "99887766"))).length())

                // What the host pulls for a subscription: from the given instant on, and nothing for a source it did not name.
                fun pull(input: JSONObject): JSONObject {
                    val id = start(native, "signals.pull", input)
                    return settle(native, automation, id).also { native.call("release", JSONObject().put("id", id).toString()) }.getJSONObject("data")
                }
                val missed = context.contentResolver.query(android.provider.CallLog.Calls.CONTENT_URI, arrayOf("date"), "type = 3", null, "date DESC")!!.use { it.moveToFirst(); it.getLong(0) }
                val arrived = pull(JSONObject().put("calls", JSONObject().put("sinceMs", missed)).put("sms", JSONObject().put("sinceMs", 0).put("serviceOnly", true)))
                assertTrue(arrived.toString(), arrived.getJSONArray("calls").getJSONObject(0).let { it.getString("direction") == "missed" && it.getString("number").contains("13800138000") })
                assertTrue(arrived.toString(), arrived.getJSONArray("sms").let { texts -> texts.length() > 0 && (0 until texts.length()).all { texts.getJSONObject(it).getString("number") == "10690000" && texts.getJSONObject(it).getString("direction") == "received" } })
                assertEquals(JSONObject().put("sms", JSONArray()).put("calls", JSONArray()).put("notifications", JSONArray()).toString(), pull(JSONObject().put("calls", JSONObject().put("sinceMs", missed + 1))).toString())

                val launcher = run("apps.read", JSONObject().put("limit", 1), emptyArray())
                assertEquals(1, records(launcher).length()); assertEquals("1", launcher.getString("cursor"))
                val installed = records(run("apps.read", JSONObject().put("limit", 100).put("cursor", "1"), emptyArray())).let { rest -> listOf(launcher.getJSONArray("records").getJSONObject(0)) + (0 until rest.length()).map { rest.getJSONObject(it) } }
                assertTrue(installed.toString(), installed.any { it.getString("ref") == "com.android.settings" && it.getString("name").isNotEmpty() } && installed.none { it.getString("ref") == context.packageName } && installed.distinctBy { it.getString("ref") }.size == installed.size)

                val contact = records(run("contacts.read", JSONObject().put("limit", 10).put("name", "KeeCo Test"))).getJSONObject(0)
                assertEquals("KeeCo Test", contact.getString("name"))
                assertTrue(contact.toString(), contact.getJSONArray("phoneNumbers").getJSONObject(0).getString("value").contains("13800138000"))
                assertEquals(1, records(run("contacts.read", JSONObject().put("limit", 10).put("phoneNumber", "13800138000"))).length())

                val event = records(run("calendar.read", JSONObject().put("limit", 10).put("startMs", 1798761600000L).put("endMs", 1798848000000L))).getJSONObject(0)
                assertEquals("KeeCo device test", event.getString("title"))
                assertTrue(event.getString("startsAt"), Regex("^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(Z|[+-]\\d\\d:\\d\\d)$").matches(event.getString("startsAt")))

                val photo = records(run("photos.read", JSONObject().put("limit", 5).put("kind", "photo"))).getJSONObject(0)
                assertTrue(photo.toString(), photo.getInt("width") > 0 && !photo.getString("ref").contains("/") && photo.getString("kind") == "photo")
                var head = ByteArray(0)
                val fetched = run("photo.fetch", JSONObject().put("ref", photo.getString("ref"))) { id ->
                    head = android.util.Base64.decode(JSONObject(native.call("read", JSONObject().put("id", id).put("offset", 0).toString())).getString("value"), android.util.Base64.NO_WRAP)
                }
                assertEquals(fetched.toString(), "completed", fetched.getString("status")); assertEquals("image/jpeg", fetched.getString("mediaType"))
                assertTrue(head.size > 2 && head[0] == 0xff.toByte() && head[1] == 0xd8.toByte())
                // A reference no confirmed listing produced fails before any dialog.
                assertEquals("failed", run("photo.fetch", JSONObject().put("ref", "content://media/external/images/media/1"), emptyArray()).getString("status"))

                val place = run("location.read")
                assertEquals(place.toString(), "completed", place.getString("status"))
                assertEquals(31.2304, place.getJSONObject("data").getDouble("latitude"), 0.05)
                assertEquals(121.4737, place.getJSONObject("data").getDouble("longitude"), 0.05)
                val wifi = run("wifi.read")
                // The emulator's own network is named AndroidWifi.
                assertTrue(wifi.toString(), wifi.getString("status") == "completed" && wifi.getJSONObject("data").let { !it.getBoolean("connected") || it.optString("name") == "AndroidWifi" })

                val at = System.currentTimeMillis() + 8000
                val scheduled = run("notification.schedule", JSONObject().put("atMs", at).put("title", "KeeCo scheduled").put("body", "device test"))
                assertEquals(scheduled.toString(), "completed", scheduled.getString("status"))
                val ref = scheduled.getString("ref")
                assertTrue(ref in KeecoDeviceNotifications.pendingKeys(context))
                val shown = context.getSystemService(NotificationManager::class.java)
                awaitCondition { shown.activeNotifications.any { it.tag == ref } }
                assertTrue(ref !in KeecoDeviceNotifications.pendingKeys(context))

                // Notification access is a settings switch, never a prompt: without it the read is refused.
                automation.executeShellCommand("cmd notification disallow_listener ${context.packageName}/${KeecoNotificationListener::class.java.name}").close()
                awaitCondition { context.packageName !in androidx.core.app.NotificationManagerCompat.getEnabledListenerPackages(context) }
                val closed = run("systemNotifications.read", JSONObject().put("limit", 10), arrayOf("继续", "取消"))
                assertEquals("failed", closed.getString("status")); assertEquals("permission_denied", closed.getString("code"))
                automation.executeShellCommand("cmd notification allow_listener ${context.packageName}/${KeecoNotificationListener::class.java.name}").close()
                automation.executeShellCommand("cmd notification post -t KeeCoShade keeco-shade shade-text").close()
                awaitCondition { context.packageName in androidx.core.app.NotificationManagerCompat.getEnabledListenerPackages(context) }
                SystemClock.sleep(1500)
                val shade = records(run("systemNotifications.read", JSONObject().put("limit", 50).put("app", "com.android.shell")))
                assertTrue(shade.toString(), (0 until shade.length()).any { shade.getJSONObject(it).getString("title") == "KeeCoShade" && shade.getJSONObject(it).getString("text") == "shade-text" })
                // KeeCo's own notification, shown a moment ago, is not something another app said.
                val own = records(run("systemNotifications.read", JSONObject().put("limit", 50)))
                assertTrue((0 until own.length()).none { own.getJSONObject(it).getString("app") == context.packageName })
                val scoped = records(run("systemNotifications.read", JSONObject().put("limit", 50).put("apps", JSONArray().put("com.android.shell"))))
                assertTrue(scoped.toString(), scoped.length() > 0 && (0 until scoped.length()).all { scoped.getJSONObject(it).getString("app") == "com.android.shell" })
                assertEquals(0, records(run("systemNotifications.read", JSONObject().put("limit", 50).put("apps", JSONArray().put("com.example.absent")))).length())
                // A notification is kept as it arrives only for an app the host subscribed to, and is handed over once.
                val subscription = JSONObject().put("notifications", JSONObject().put("apps", JSONArray().put("com.android.shell")))
                fun kept() = pull(subscription).getJSONArray("notifications").let { all -> (0 until all.length()).map { all.getJSONObject(it).getString("title") } }
                automation.executeShellCommand("cmd notification post -t KeeCoUnasked keeco-unasked unasked-text").close()
                SystemClock.sleep(1500)
                assertEquals(emptyList<String>(), kept())
                automation.executeShellCommand("cmd notification post -t KeeCoSignal keeco-signal signal-text").close()
                awaitCondition { "KeeCoSignal" in kept() }
                assertEquals(emptyList<String>(), kept())
                pull(JSONObject())

                val every = listOf("display.brightness", "display.screen-timeout", "display.dark-mode", "sound.volume.media", "sound.volume.ring", "sound.volume.alarm", "sound.ringer-mode", "focus.do-not-disturb", "network.wifi", "network.bluetooth", "network.mobile-data", "network.airplane-mode", "power.battery-saver")
                val snapshot = run("settings.read", JSONObject().put("keys", JSONArray(every)), emptyArray())
                assertEquals(snapshot.toString(), "completed", snapshot.getString("status"))
                val read = snapshot.getJSONObject("data").getJSONArray("settings")
                assertEquals(every, (0 until read.length()).map { read.getJSONObject(it).getString("key") })
                assertTrue(snapshot.toString(), read.getJSONObject(0).getInt("value") in 0..100 && read.getJSONObject(8).get("value") is Boolean)
                // A volume is the app's to set; the change names the earlier value so that it can be put back.
                val audio = context.getSystemService(android.media.AudioManager::class.java)
                val quiet = run("settings.set", JSONObject().put("key", "sound.volume.media").put("value", 40)).getJSONObject("data")
                assertEquals(Math.round(0.4f * audio.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC)), audio.getStreamVolume(android.media.AudioManager.STREAM_MUSIC))
                assertEquals(quiet.getInt("previous"), run("settings.set", JSONObject().put("key", "sound.volume.media").put("value", quiet.getInt("previous"))).getJSONObject("data").getInt("current"))
                // Brightness needs the person's special access first.
                automation.executeShellCommand("appops set ${context.packageName} WRITE_SETTINGS default").close()
                awaitCondition { !android.provider.Settings.System.canWrite(context) }
                assertEquals("permission_denied", run("settings.set", JSONObject().put("key", "display.brightness").put("value", 50), arrayOf("继续", "取消")).optString("code"))
                automation.executeShellCommand("appops set ${context.packageName} WRITE_SETTINGS allow").close()
                awaitCondition { android.provider.Settings.System.canWrite(context) }
                val bright = run("settings.set", JSONObject().put("key", "display.brightness").put("value", 50)).getJSONObject("data")
                assertEquals(128, android.provider.Settings.System.getInt(context.contentResolver, android.provider.Settings.System.SCREEN_BRIGHTNESS))
                assertEquals(50, bright.getInt("current"))
                run("settings.set", JSONObject().put("key", "display.brightness").put("value", bright.getInt("previous")))
                // What only the person may switch is never reported as changed.
                assertEquals("settings_panel_required", run("settings.set", JSONObject().put("key", "network.wifi").put("value", false), emptyArray()).optString("code"))
                assertEquals("opened", run("settings.open", JSONObject().put("key", "network.wifi"), emptyArray()).getString("status"))
                automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
            } finally {
                native.call("close", "{}")
            }
        }
    }

    /** Runs on the same seeded emulator. Writes are checked against what the system then holds. */
    @Test
    fun writesFoldersAccessAndSharingReachTheSystem() {
        val arguments = InstrumentationRegistry.getArguments()
        assumeTrue(arguments.getString("isolatedDevice") == "1" && arguments.getString("deviceData") == "1")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val native = KeecoDeviceFacilities()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            fun run(action: String, input: JSONObject = JSONObject(), buttons: Array<String> = allow, approved: Boolean = false, use: (Int) -> Unit = {}): JSONObject {
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val id = start(native, action, input, approved)
                val result = settle(native, automation, id, *buttons)
                if (result.getString("status") == "completed") use(id)
                native.call("release", JSONObject().put("id", id).toString())
                return result
            }
            fun list(result: JSONArray) = (0 until result.length()).map { result.getJSONObject(it) }
            fun bytes(id: Int) = android.util.Base64.decode(JSONObject(native.call("read", JSONObject().put("id", id).put("offset", 0).toString())).getString("value"), android.util.Base64.NO_WRAP)
            fun shell(command: String) { android.os.ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(command)).use { it.readBytes() } }
            try {
                val status = run("status.read").getJSONObject("data")
                assertTrue(status.toString(), status.getLong("storageTotalBytes") > status.getLong("storageFreeBytes") && status.getLong("storageFreeBytes") > 0)

                val albums = list(records(run("albums.read", JSONObject().put("limit", 50))))
                val movies = albums.first { it.getString("title") == "Movies" }
                assertTrue(albums.toString(), movies.getInt("count") >= 1 && albums.any { it.getString("title") == "Pictures" })
                val page = run("photos.read", JSONObject().put("album", movies.getString("ref")).put("limit", 10))
                val videos = list(records(page))
                assertTrue(videos.toString(), videos.isNotEmpty() && videos.all { it.getString("kind") == "video" && it.has("durationSeconds") })
                assertEquals(movies.getInt("count"), page.getInt("totalCount"))
                val countInput = JSONObject().put("album", movies.getString("ref")).put("kind", "video").put("countOnly", true)
                val count = KeecoDeviceData(context, "photos.read", countInput)
                assertTrue(count.title.contains("视频数量") && count.scope.contains("只返回数量") && !count.scope.contains("地点"))
                assertTrue(android.Manifest.permission.ACCESS_MEDIA_LOCATION !in count.permissions)
                val counted = run("photos.read", countInput)
                assertEquals(0, records(counted).length())
                assertEquals(page.getInt("totalCount"), counted.getInt("totalCount"))
                assertTrue(!counted.has("cursor"))
                assertEquals(0, run("photos.read", JSONObject(countInput.toString()).put("kind", "photo")).getInt("totalCount"))
                assertEquals("failed", run("photos.read", JSONObject(countInput.toString()).put("limit", 1).put("cursor", "1"), emptyArray()).getString("status"))
                assertEquals("failed", run("photos.read", JSONObject().put("limit", 1).put("countOnly", "true"), emptyArray()).getString("status"))
                assertTrue(list(records(run("photos.read", JSONObject().put("limit", 50).put("kind", "photo")))).all { it.getString("kind") == "photo" })
                var head = ByteArray(0)
                val clip = run("photo.fetch", JSONObject().put("ref", videos[0].getString("ref"))) { head = bytes(it) }
                assertEquals(clip.toString(), "video/mp4", clip.optString("mediaType"))
                assertEquals("ftyp", String(head, 4, 4, Charsets.US_ASCII))

                val calendars = list(records(run("calendars.read", JSONObject().put("limit", 50))))
                val own = calendars.first { it.getString("title") == "KeeCo test" }
                assertEquals("keeco-test", own.getString("account"))
                val day = JSONObject().put("limit", 10).put("startMs", 1798761600000L).put("endMs", 1798848000000L)
                assertEquals(1, records(run("calendar.read", JSONObject(day.toString()).put("calendars", JSONArray().put(own.getString("ref"))))).length())
                assertEquals(0, records(run("calendar.read", JSONObject(day.toString()).put("calendars", JSONArray().put("calendar:987654321")))).length())
                assertEquals(0, records(run("calendar.read", JSONObject(day.toString()).put("calendars", JSONArray()))).length())

                // The person's approval of the exact call in KeeCo stands in for the device's own question, not for the system's.
                val begin = 1798941600000L
                val made = run("event.create", JSONObject().put("startMs", begin).put("endMs", begin + 3600000).put("title", "KeeCo created").put("notes", "by test").put("location", "Room 1"),
                    arrayOf("permission_allow_button"), approved = true)
                assertEquals(made.toString(), "completed", made.getString("status"))
                val window = JSONObject().put("limit", 20).put("startMs", begin - 3600000).put("endMs", begin + 4 * 86400000L)
                val created = list(records(run("calendar.read", window))).single { it.getString("title") == "KeeCo created" }
                assertEquals(made.getString("ref"), created.getString("ref")); assertEquals("Room 1", created.getString("location"))
                // A delete is never covered by that approval: the device shows what will go and asks.
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val asked = start(native, "event.delete", JSONObject().put("ref", made.getString("ref")), true)
                awaitCondition { automation.rootInActiveWindow?.findAccessibilityNodeInfosByText("KeeCo created")?.isNotEmpty() == true }
                assertEquals("cancelled", settle(native, automation, asked, "取消").getString("status"))
                assertEquals("completed", run("event.delete", JSONObject().put("ref", made.getString("ref"))).getString("status"))
                assertTrue(list(records(run("calendar.read", window))).none { it.getString("title") == "KeeCo created" })
                assertEquals("data_unavailable", run("event.delete", JSONObject().put("ref", made.getString("ref"))).optString("code"))
                // One occurrence of a repeating event goes; the rest of the series stays.
                val series = android.content.ContentUris.parseId(context.contentResolver.insert(android.provider.CalendarContract.Events.CONTENT_URI, android.content.ContentValues().apply {
                    put("calendar_id", own.getString("ref").substring(9).toLong()); put("title", "KeeCo series"); put("dtstart", begin); put("duration", "PT1H"); put("rrule", "FREQ=DAILY;COUNT=3"); put("eventTimezone", "UTC")
                })!!)
                try {
                    val each = list(records(run("calendar.read", window))).filter { it.getString("title") == "KeeCo series" }
                    assertEquals(3, each.size)
                    assertEquals("completed", run("event.delete", JSONObject().put("ref", each[1].getString("ref"))).getString("status"))
                    val left = list(records(run("calendar.read", window))).filter { it.getString("title") == "KeeCo series" }
                    assertEquals(listOf(each[0].getString("ref"), each[2].getString("ref")), left.map { it.getString("ref") })
                } finally { context.contentResolver.delete(android.content.ContentUris.withAppendedId(android.provider.CalendarContract.Events.CONTENT_URI, series), null, null) }

                val person = run("contact.create", JSONObject().put("name", "KeeCo Made").put("organization", "KeeCo Lab").put("phoneNumbers", JSONArray().put("13900139000")).put("emailAddresses", JSONArray().put("made@example.com")))
                assertEquals(person.toString(), "completed", person.getString("status"))
                val found = list(records(run("contacts.read", JSONObject().put("limit", 10).put("name", "KeeCo Made")))).single()
                assertEquals(person.getString("ref"), found.getString("ref")); assertEquals("KeeCo Lab", found.getString("organization"))
                assertTrue(found.toString(), found.getJSONArray("phoneNumbers").getJSONObject(0).getString("value").contains("13900139000") && found.getJSONArray("emailAddresses").getJSONObject(0).getString("value") == "made@example.com")
                assertEquals("completed", run("contact.delete", JSONObject().put("ref", person.getString("ref"))).getString("status"))
                assertEquals(0, records(run("contacts.read", JSONObject().put("limit", 10).put("name", "KeeCo Made"))).length())

                shell("appops set ${context.packageName} GET_USAGE_STATS default")
                awaitCondition { KeecoDeviceAccess.state(context, "usage") == "denied" }
                val now = System.currentTimeMillis()
                val period = JSONObject().put("limit", 100).put("startMs", now - 86400000).put("endMs", now)
                assertEquals("permission_denied", run("usage.read", period, arrayOf("继续", "取消")).optString("code"))
                shell("appops set ${context.packageName} GET_USAGE_STATS allow")
                awaitCondition { KeecoDeviceAccess.state(context, "usage") == "granted" }
                val used = list(records(run("usage.read", period)))
                assertTrue(used.toString(), used.any { it.getString("app") == context.packageName && it.getInt("foregroundSeconds") > 0 } && used.zipWithNext().all { it.first.getInt("foregroundSeconds") >= it.second.getInt("foregroundSeconds") })

                val picture = list(records(run("mms.read", JSONObject().put("limit", 10)))).first { it.getString("subject") == "KeeCo mms" }
                assertEquals("10690000", picture.getString("number")); assertEquals(1, picture.getInt("attachments")); assertEquals("received", picture.getString("direction"))
                assertTrue(picture.getString("body").startsWith("KeeCo mms body"))
                assertEquals(0, records(run("mms.read", JSONObject().put("limit", 10).put("number", "99887766"))).length())
                assertTrue(records(run("mms.read", JSONObject().put("limit", 10).put("serviceOnly", true))).length() > 0)
                // A person's own mobile number is not a service number.
                val service = list(records(run("sms.read", JSONObject().put("limit", 100).put("serviceOnly", true))))
                assertTrue(service.toString(), service.isNotEmpty() && service.all { it.getString("number") == "10690000" })
                assertEquals(0, records(run("sms.read", JSONObject().put("limit", 10).put("startMs", now).put("endMs", now + 1))).length())

                assertEquals("completed", run("bluetooth.read", JSONObject().put("limit", 10)).getString("status"))
                val song = list(records(run("music.read", JSONObject().put("limit", 10).put("query", "keeco-device")))).single()
                assertEquals("keeco-device-test", song.getString("title")); assertEquals(2, song.getInt("durationSeconds"))
                assertEquals(0, records(run("music.read", JSONObject().put("limit", 10).put("query", "no such song"))).length())

                // Only what the person picked in the system picker is reachable, and only by name below it.
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val picking = start(native, "folder.grant", JSONObject())
                // The picker reopens where it was last left.
                awaitCondition {
                    val window = automation.rootInActiveWindow
                    fun tap(text: String) = window?.findAccessibilityNodeInfosByText(text)?.filter { it.text?.toString().equals(text, true) }
                        ?.firstNotNullOfOrNull { found -> generateSequence(found) { it.parent }.take(4).firstOrNull { it.isClickable && it.isEnabled } }?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
                    val inside = window?.findAccessibilityNodeInfosByText("Files in KeeCoFolder")?.isNotEmpty() == true
                    val done = tap("ALLOW")
                    if (!done && !(inside && tap("USE THIS FOLDER")) && !inside && !tap("KeeCoFolder")) tap("Documents")
                    if (!done) SystemClock.sleep(500)
                    done
                }
                val folder = settle(native, automation, picking)
                native.call("release", JSONObject().put("id", picking).toString())
                assertEquals(folder.toString(), "completed", folder.getString("status"))
                val root = folder.getJSONObject("data").getString("ref")
                assertEquals("KeeCoFolder", folder.getJSONObject("data").getString("name"))
                assertEquals(root, list(records(run("folders.read", JSONObject().put("limit", 10), emptyArray()))).single().getString("ref"))
                val top = list(records(run("folder.list", JSONObject().put("ref", root).put("limit", 10))))
                assertEquals(listOf("sub", "note.txt"), top.map { it.getString("path") })
                assertEquals("folder", top[0].getString("kind")); assertEquals(18, top[1].getInt("sizeBytes"))
                assertEquals("sub/inner.txt", list(records(run("folder.list", JSONObject().put("ref", root).put("path", "sub").put("limit", 10)))).single().getString("path"))
                var note = ByteArray(0)
                val fetched = run("folder.fetch", JSONObject().put("ref", root).put("path", "note.txt")) { note = bytes(it) }
                assertEquals(fetched.toString(), "note.txt", fetched.optString("name")); assertEquals("KeeCo folder note\n", String(note))
                assertEquals("failed", run("folder.fetch", JSONObject().put("ref", root).put("path", "../Documents/KeeCoFolder/note.txt"), emptyArray()).getString("status"))
                assertEquals("folder_unavailable", run("folder.list", JSONObject().put("ref", root).put("path", "missing").put("limit", 10)).optString("code"))
                assertEquals("file_unavailable_or_too_large", run("folder.fetch", JSONObject().put("ref", root).put("path", "sub")).optString("code"))
                assertEquals("completed", run("folder.revoke", JSONObject().put("ref", root), emptyArray()).getString("status"))
                assertEquals(0, records(run("folders.read", JSONObject().put("limit", 10), emptyArray())).length())
                assertEquals("folder_unavailable", run("folder.list", JSONObject().put("ref", root).put("limit", 10), emptyArray()).optString("code"))
                assertTrue(context.contentResolver.persistedUriPermissions.isEmpty())

                assertEquals("opened", run("timer.start", JSONObject().put("seconds", 90).put("label", "KeeCo timer"), emptyArray(), approved = true).getString("status"))
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }

                val ring = System.currentTimeMillis() + 9000
                val alarm = run("alarm.set", JSONObject().put("atMs", ring).put("label", "KeeCo alarm"), arrayOf("permission_allow_button"), approved = true)
                assertEquals(alarm.toString(), "completed", alarm.getString("status"))
                val later = run("alarm.set", JSONObject().put("atMs", ring + 86400000L * 40).put("label", "KeeCo later"))
                assertEquals(listOf(alarm.getString("ref"), later.getString("ref")), list(records(run("alarms.read", JSONObject().put("limit", 10)))).map { it.getString("ref") })
                assertEquals(ring, context.getSystemService(android.app.AlarmManager::class.java).nextAlarmClock.triggerTime)
                assertEquals("completed", run("alarm.cancel", JSONObject().put("ref", later.getString("ref")), emptyArray(), approved = true).getString("status"))
                assertEquals("alarm_unavailable", run("alarm.cancel", JSONObject().put("ref", later.getString("ref"))).optString("code"))
                val shown = context.getSystemService(NotificationManager::class.java)
                awaitCondition { shown.activeNotifications.any { it.tag == alarm.getString("ref") } }
                val ringing = shown.activeNotifications.first { it.tag == alarm.getString("ref") }.notification
                assertTrue(ringing.flags and android.app.Notification.FLAG_INSISTENT != 0 && ringing.category == android.app.Notification.CATEGORY_ALARM)
                assertEquals(android.media.AudioAttributes.USAGE_ALARM, shown.getNotificationChannel(ringing.channelId).audioAttributes.usage)
                ringing.actions.single().actionIntent.send()
                awaitCondition { shown.activeNotifications.none { it.tag == alarm.getString("ref") } }
                assertEquals(0, records(run("alarms.read", JSONObject().put("limit", 10))).length())

                val access = list(run("access.read", JSONObject(), emptyArray()).getJSONObject("data").getJSONArray("access")).associate { it.getString("permission") to it.getString("state") }
                assertEquals(setOf("calendar", "contacts", "photos", "location", "sms", "calls", "notifications", "notification-access", "alarms", "settings-write", "do-not-disturb", "usage", "music", "bluetooth"), access.keys)
                assertTrue(access.toString(), listOf("calendar", "contacts", "photos", "sms", "usage", "music", "alarms", "notifications").all { access[it] == "granted" })
                assertEquals("granted", run("access.request", JSONObject().put("permission", "calendar"), emptyArray()).getJSONObject("data").getString("state"))
                // A special access has no prompt: asking for it leads to its page in system settings.
                shell("appops set ${context.packageName} WRITE_SETTINGS default")
                awaitCondition { KeecoDeviceAccess.state(context, "settings-write") == "denied" }
                assertEquals("opened", run("access.request", JSONObject().put("permission", "settings-write"), emptyArray()).getString("status"))
                awaitCondition { automation.rootInActiveWindow?.packageName?.toString() == "com.android.settings" }
                automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                shell("appops set ${context.packageName} WRITE_SETTINGS allow")

                // The code goes to the clipboard at the person's tap and nowhere else.
                val clipboard = context.getSystemService(android.content.ClipboardManager::class.java)
                val texts = list(records(run("sms.read", JSONObject().put("limit", 100))))
                val coded = run("code.copy", JSONObject().put("source", "sms").put("ref", texts.first { it.getString("body").contains("verification code") }.getString("ref")), emptyArray())
                assertEquals(JSONObject().put("status", "completed").toString(), coded.toString())
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                assertEquals("482913", clipboard.primaryClip!!.getItemAt(0).text.toString())
                assertTrue(clipboard.primaryClipDescription!!.extras.getBoolean("android.content.extra.IS_SENSITIVE"))
                assertEquals("code_unavailable", run("code.copy", JSONObject().put("source", "sms").put("ref", texts.first { it.getString("body").contains("see you") }.getString("ref")), emptyArray()).optString("code"))
                assertEquals("completed", run("code.copy", JSONObject().put("source", "mms").put("ref", picture.getString("ref")), emptyArray()).getString("status"))
                assertEquals("771204", clipboard.primaryClip!!.getItemAt(0).text.toString())
                shell("cmd notification allow_listener ${context.packageName}/${KeecoNotificationListener::class.java.name}")
                shell("cmd notification post -t KeeCoCode keeco-otp verification-code-135790")
                awaitCondition { context.packageName in androidx.core.app.NotificationManagerCompat.getEnabledListenerPackages(context) }
                SystemClock.sleep(1500)
                val notice = list(records(run("systemNotifications.read", JSONObject().put("limit", 50).put("app", "com.android.shell")))).first { it.getString("ref").contains("keeco-otp") }
                assertEquals("completed", run("code.copy", JSONObject().put("source", "notification").put("ref", notice.getString("ref")), emptyArray()).getString("status"))
                assertEquals("135790", clipboard.primaryClip!!.getItemAt(0).text.toString())

                // What another app shares waits until the person's page takes it, once.
                fun shared() = JSONObject(native.call("describe", "{}")).getJSONObject("value").optBoolean("shared")
                assertTrue(!shared())
                assertEquals("share_unavailable", run("share.receive", JSONObject(), emptyArray()).optString("code"))
                val target = "${context.packageName}/${MainActivity::class.java.name}"
                shell("am start -n $target -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT shared-words")
                awaitCondition { shared() }
                assertEquals("shared-words", run("share.receive", JSONObject(), emptyArray()).getJSONObject("data").getString("text"))
                assertTrue(!shared())
                val image = context.contentResolver.query(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, arrayOf("_id"), "_display_name = ?", arrayOf("keeco-device-test.png"), null)!!.use { it.moveToFirst(); it.getLong(0) }
                shell("am start -n $target -a android.intent.action.SEND -t image/png --eu android.intent.extra.STREAM content://media/external/images/media/$image")
                awaitCondition { shared() }
                val file = run("share.receive", JSONObject(), emptyArray()) { head = bytes(it) }
                assertEquals(file.toString(), "image/png", file.optString("mediaType")); assertEquals("keeco-device-test.png", file.getString("name"))
                assertEquals("PNG", String(head, 1, 3, Charsets.US_ASCII))
                // A sender cannot point KeeCo at KeeCo's own files.
                shell("am start -n $target -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM content://${context.packageName}.fileprovider/exports/x")
                SystemClock.sleep(1500)
                assertTrue(!shared())

                val near = run("location.read", JSONObject().put("approximate", true))
                assertEquals(near.toString(), "completed", near.getString("status"))

                // Stands in for the Shizuku binding only: the same shell identity runs the switch, so this
                // establishes what the facility does with a ready lane, not the binding itself.
                KeecoDeviceSettings.privileged = object : KeecoPrivilegedSettings {
                    override val ready = true
                    override fun write(key: String, value: Boolean): Boolean { shell("cmd uimode night ${if (value) "yes" else "no"}"); return key == "display.dark-mode" }
                }
                val dark = run("settings.set", JSONObject().put("key", "display.dark-mode").put("value", true), emptyArray(), approved = true)
                assertEquals(dark.toString(), true, dark.getJSONObject("data").getBoolean("current"))
                assertEquals(false, run("settings.set", JSONObject().put("key", "display.dark-mode").put("value", false)).getJSONObject("data").getBoolean("current"))
            } finally {
                KeecoDeviceSettings.privileged = null
                native.call("close", "{}")
            }
        }
    }

    /** Runs after READ_SMS was revoked and marked user-fixed, the state a person reaches by refusing the prompt twice. */
    @Test
    fun refusedPermissionLeadsToSettings() {
        val arguments = InstrumentationRegistry.getArguments()
        assumeTrue(arguments.getString("isolatedDevice") == "1" && arguments.getString("refused") == "sms")
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val native = KeecoDeviceFacilities()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            try {
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val result = settle(native, automation, start(native, "sms.read", JSONObject().put("limit", 1)), "继续", "去设置")
                assertEquals("failed", result.getString("status")); assertEquals("permission_denied", result.getString("code"))
                awaitCondition { automation.rootInActiveWindow?.packageName?.toString() == "com.android.settings" }
            } finally {
                native.call("close", "{}")
            }
        }
    }
}
