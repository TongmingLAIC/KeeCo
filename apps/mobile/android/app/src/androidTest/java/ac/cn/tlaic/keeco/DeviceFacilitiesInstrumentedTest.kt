package ac.cn.tlaic.keeco

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.app.NotificationManager
import android.app.UiAutomation
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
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
    fun systemRecordPermissionsWithoutPrompting() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        assumeTrue(context.packageName.endsWith(".acceptance"))
        val records = mapOf(
            "calendar" to (Manifest.permission.READ_CALENDAR to Manifest.permission.WRITE_CALENDAR),
            "contacts" to (Manifest.permission.READ_CONTACTS to Manifest.permission.WRITE_CONTACTS)
        )
        val permissions = records.values.flatMap { it.toList() } +
            if (Build.VERSION.SDK_INT >= 33) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()
        fun snapshot() = Triple(
            permissions.associateWith { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED },
            context.getSystemService(NotificationManager::class.java).areNotificationsEnabled(),
            context.getSharedPreferences("keeco-device-access", Context.MODE_PRIVATE)
                .getStringSet("asked", emptySet()).orEmpty().toSet()
        )
        val before = snapshot()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val native = KeecoDeviceFacilities()
            try {
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val actions = JSONObject(native.call("describe", "{}")).getJSONObject("value").getJSONArray("actions")
                val offered = (0 until actions.length()).map { actions.getString(it) }
                for (action in listOf("calendar.read", "event.create", "contacts.read", "contact.create",
                        "notification.schedule", "access.read")) assertTrue(action, action in offered)
                val id = start(native, "access.read", JSONObject())
                var result = poll(native, id)
                awaitCondition {
                    if (result.getString("status") == "pending") result = poll(native, id)
                    result.getString("status") != "pending"
                }
                assertEquals("completed", result.getString("status"))
                val rows = result.getJSONObject("data").getJSONArray("access")
                val access = (0 until rows.length()).map { rows.getJSONObject(it) }
                val (grants, notificationsEnabled, asked) = before
                fun checkRow(name: String, state: String, limitedTo: String? = null) {
                    val row = access.single { it.getString("permission") == name }
                    assertEquals(name, state, row.getString("state"))
                    if (limitedTo == null) assertTrue(name, !row.has("limitedTo"))
                    else assertEquals(name, limitedTo, row.getString("limitedTo"))
                }
                for ((name, pair) in records) {
                    val read = grants.getValue(pair.first)
                    val write = grants.getValue(pair.second)
                    when {
                        read && write -> checkRow(name, "granted")
                        read -> checkRow(name, "limited", "read")
                        write -> checkRow(name, "limited", "write")
                        pair.first in asked || pair.second in asked -> checkRow(name, "denied")
                        else -> checkRow(name, "not-determined")
                    }
                }
                val post = grants[Manifest.permission.POST_NOTIFICATIONS]
                checkRow("notifications", when {
                    notificationsEnabled && post != false -> "granted"
                    post == false && Manifest.permission.POST_NOTIFICATIONS !in asked -> "not-determined"
                    else -> "denied"
                })
                assertEquals(before, snapshot())
            } finally { native.call("close", "{}") }
        }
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
                    if (action == "contact.pick" && KeecoEditors.resolve(
                            InstrumentationRegistry.getInstrumentation().targetContext, KeecoContacts.picker()) == null) {
                        assertTrue(!native.call("describe", "{}").contains("contact.pick"))
                        continue
                    }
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
                    assertEquals("cancelled", JSONObject(native.call("release", payload)).getString("value"))
                    assertTrue(JSONObject(native.call("poll", payload)).has("error"))
                }
            } finally {
                native.call("close", "{}")
            }
        }
    }

    private fun poll(native: KeecoDeviceFacilities, id: Int) = JSONObject(native.call("poll", JSONObject().put("id", id).toString())).getJSONObject("value")
    private fun start(native: KeecoDeviceFacilities, action: String, input: JSONObject, approved: Boolean = false) =
        JSONObject(native.call("start", JSONObject().put("action", action).put("accountScope", "acceptance-owner").put("input", input).apply {
            if (approved) put("approved", true)
            if (action == "signals.pull") put("expiresAt", System.currentTimeMillis() + 120_000)
        }.toString())).getInt("value")

    /** Presses the named button of KeeCo's own dialog, or one of the system's permission prompt. */
    private fun settle(native: KeecoDeviceFacilities, automation: UiAutomation, id: Int, vararg buttons: String): JSONObject {
        val deadline = SystemClock.elapsedRealtime() + 40000
        while (true) {
            val result = poll(native, id)
            if (result.getString("status") != "pending") return result
            assertTrue("Device job did not settle", SystemClock.elapsedRealtime() < deadline)
            val root = automation.rootInActiveWindow
            val button = buttons.firstNotNullOfOrNull { name ->
                (if (name == "继续" && root?.packageName == InstrumentationRegistry.getInstrumentation().targetContext.packageName) root.findAccessibilityNodeInfosByViewId("android:id/button1")
                 else if (name.startsWith("permission_")) root?.findAccessibilityNodeInfosByViewId("com.android.permissioncontroller:id/$name") else root?.findAccessibilityNodeInfosByText(name))
                    ?.firstNotNullOfOrNull { found -> generateSequence(found) { it.parent }.take(4).firstOrNull { it.isClickable } }
            }
            button?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            SystemClock.sleep(300)
        }
    }
    private val allow = arrayOf("继续", "permission_allow_button", "permission_allow_foreground_only_button", "permission_allow_all_button")
    private fun records(result: JSONObject): JSONArray { assertEquals(result.toString(), "completed", result.getString("status")); return result.getJSONArray("records") }

    private fun agentQuery(action: String, input: JSONObject) =
        JSONObject().put("action", action).put("input", input).put("agentRead", true)

    private fun delegated(native: KeecoDeviceFacilities, automation: UiAutomation, action: String, input: JSONObject): JSONObject {
        val id = JSONObject(native.call("start", agentQuery(action, input).toString())).getInt("value")
        // No KeeCo or system button is pressed here.
        return try { settle(native, automation, id) }
        finally { native.call("release", JSONObject().put("id", id).toString()) }
    }

    @Test
    fun onlyFirstPageMetadataCanUseAnAgentRead() {
        val queries = mapOf(
            "calendar.read" to JSONObject().put("startMs", 1000).put("endMs", 2000).put("calendars", JSONArray().put("selected")),
            "calendars.read" to JSONObject(), "contacts.read" to JSONObject().put("name", "KeeCo Test"),
            "photos.read" to JSONObject().put("countOnly", true).put("includeAlbums", false), "albums.read" to JSONObject()
        )
        for ((action, input) in queries) {
            input.put("limit", 1)
            assertTrue(action, KeecoDeviceData.agentRead(action, input, agentQuery(action, input)))
            for (marker in listOf(1, "true", false, JSONObject.NULL))
                assertTrue(!KeecoDeviceData.agentRead(action, input, agentQuery(action, input).put("agentRead", marker)))
            for (key in listOf("approved", "continuation", "cursor", "chooseOnDevice", "album", "accountScope", "personal")) {
                assertTrue(!KeecoDeviceData.agentRead(action, input, agentQuery(action, input).put(key, false)))
                val injected = JSONObject(input.toString()).put(key, "x")
                assertTrue(!KeecoDeviceData.agentRead(action, injected, agentQuery(action, injected)))
            }
            assertTrue(!KeecoDeviceData.cardApproved(action, input, agentQuery(action, input).put("approved", true)))
        }
        for (action in listOf("location.read", "photo.fetch", "folder.list", "folder.fetch", "event.create", "contact.delete", "music.read", "sms.read"))
            assertTrue(!KeecoDeviceData.agentRead(action, JSONObject(), agentQuery(action, JSONObject())))
        for (input in listOf(JSONObject().put("countOnly", 1), JSONObject().put("startAt", "2026-01-01T00:00:00Z"),
            JSONObject().put("kind", JSONObject.NULL), JSONObject().put("includeAlbums", true)))
            assertTrue(!KeecoDeviceData.agentRead("photos.read", input, agentQuery("photos.read", input)))
        val card = JSONObject().put("approved", true)
        assertTrue(KeecoDeviceData.cardApproved("location.read", JSONObject(), card))
        assertTrue(KeecoDeviceData.cardApproved("location.read", JSONObject().put("approximate", true), card))
        for (input in listOf(JSONObject().put("approved", true), JSONObject().put("approximate", 1), JSONObject().put("days", 2)))
            assertTrue(!KeecoDeviceData.cardApproved("location.read", input, card))
        assertTrue(!KeecoDeviceData.cardApproved("location.read", JSONObject(), JSONObject().put("approved", 1)))
    }

    @Test
    fun firstReadNeverRetriesOrExpandsPartialGrants() {
        val target = InstrumentationRegistry.getInstrumentation().targetContext
        val fixture = "keeco-test-agent-read-" + java.util.UUID.randomUUID()
        val grants = mutableSetOf<String>()
        val context = object : android.content.ContextWrapper(target) {
            override fun checkSelfPermission(permission: String): Int =
                if (permission in grants) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
            override fun getSharedPreferences(name: String, mode: Int) = target.getSharedPreferences(fixture, mode)
        }
        try {
            for ((action, group) in listOf("contacts.read" to "contacts", "calendars.read" to "calendar")) {
                val query = KeecoDeviceData(context, action, JSONObject().put("limit", 1))
                val (read, write) = KeecoDeviceAccess.runtime(group)
                assertEquals(listOf(read), query.firstReadPermissions().toList())
                grants.add(write)
                assertTrue(!query.granted && query.firstReadPermissions().isEmpty())
                grants.clear()
                KeecoDeviceAccess.asked(context, arrayOf(read))
                assertTrue(!query.granted && query.firstReadPermissions().isEmpty())
                grants.add(read)
                assertTrue(query.granted && query.firstReadPermissions().isEmpty())
                assertEquals(read, query.readPermission())
                grants.clear()
            }
            val approximate = android.Manifest.permission.ACCESS_COARSE_LOCATION
            val query = KeecoDeviceData(context, "location.read", JSONObject().put("approximate", true))
            assertEquals(listOf(approximate), query.firstReadPermissions().toList())
            grants.add(approximate)
            val location = KeecoDeviceData(context, "location.read", JSONObject())
            assertTrue(location.granted && location.firstReadPermissions().isEmpty())
            assertEquals(approximate, location.readPermission())
            if (android.os.Build.VERSION.SDK_INT >= 33) {
                val photo = KeecoDeviceData(context, "photos.read", JSONObject().put("limit", 1).put("kind", "photo"))
                assertTrue(android.Manifest.permission.READ_MEDIA_IMAGES in photo.firstReadPermissions())
                assertTrue(android.Manifest.permission.READ_MEDIA_VIDEO !in photo.firstReadPermissions())
                assertTrue(android.Manifest.permission.ACCESS_MEDIA_LOCATION !in photo.firstReadPermissions())
                assertTrue(android.Manifest.permission.ACCESS_MEDIA_LOCATION !in photo.permissions)
                grants.add(android.Manifest.permission.READ_MEDIA_VIDEO)
                assertTrue(!photo.granted && photo.firstReadPermissions().isEmpty())
            }
        } finally { target.deleteSharedPreferences(fixture) }
    }

    @Test
    fun agentReadEmptyCalendarScopeDoesNotPromptOrRead() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val native = KeecoDeviceFacilities()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            try {
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val before = KeecoDeviceAccess.state(context, "calendar")
                val input = JSONObject().put("limit", 1).put("startMs", 1000L).put("endMs", 2000L).put("calendars", JSONArray())
                for (extra in listOf("approved", "continuation")) {
                    val request = agentQuery("calendar.read", input).put(extra, true)
                    assertTrue(JSONObject(native.call("start", request.toString())).has("error"))
                }
                assertEquals(0, records(delegated(native, automation, "calendar.read", input)).length())
                assertEquals(before, KeecoDeviceAccess.state(context, "calendar"))
            } finally { native.call("close", "{}") }
        }
    }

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
                for (action in listOf("contacts.read", "calendar.read", "photos.read", "photo.fetch", "status.read", "location.read", "clock.alarm", "notification.schedule", "sms.read", "calls.read", "systemNotifications.read", "settings.read", "settings.set", "settings.open",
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
                assertEquals("KeeCo Test", records(delegated(native, automation, "contacts.read",
                    JSONObject().put("limit", 1).put("name", "KeeCo Test"))).getJSONObject(0).getString("name"))
                assertEquals(event.getString("title"), records(delegated(native, automation, "calendar.read",
                    JSONObject().put("limit", 1).put("startMs", 1798761600000L).put("endMs", 1798848000000L))).getJSONObject(0).getString("title"))
                assertEquals(photo.getString("ref"), records(delegated(native, automation, "photos.read",
                    JSONObject().put("limit", 1).put("kind", "photo"))).getJSONObject(0).getString("ref"))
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
                val before = KeecoDeviceNotifications.pendingKeys(context).toSet()
                val interrupted = KeecoWriteAttempt()
                val stopped = runCatching {
                    KeecoDeviceNotifications.schedule(context, "fixture", System.currentTimeMillis() + 60000,
                        "Interrupted", "", { interrupted.checkStep(true, true) }, {
                            interrupted.checkStep(false, true, continuing = true)
                        })
                }
                assertTrue(stopped.exceptionOrNull() is IllegalStateException && interrupted.started)
                assertEquals(before, KeecoDeviceNotifications.pendingKeys(context).toSet())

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
                assertTrue(listOf("storageTotalBytes", "storageFreeBytes", "audioOutput").none(status::has))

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
                val photos = list(records(run("photos.read", JSONObject().put("limit", 50).put("kind", "photo"))))
                assertTrue(photos.isNotEmpty() && photos.all { it.getString("kind") == "photo" })
                assertTrue((photos + videos).all { !it.has("latitude") && !it.has("longitude") && !it.has("location") })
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
                val utc = java.text.SimpleDateFormat("yyyyMMdd'T'HHmmss'Z'", java.util.Locale.US).apply {
                    timeZone = java.util.TimeZone.getTimeZone("UTC")
                }
                fun date(day: Int) = utc.format(java.util.Date(begin + day * 86400000L))
                val dates = (0..2).joinToString(",") { date(it) }
                for ((rule, extra) in listOf("FREQ=DAILY;COUNT=3" to null, null to dates, "FREQ=DAILY;COUNT=2" to date(2))) {
                    val series = context.contentResolver.insert(android.provider.CalendarContract.Events.CONTENT_URI,
                        android.content.ContentValues().apply {
                            put("calendar_id", own.getString("ref").substring(9).toLong())
                            put("title", "KeeCo series")
                            put("dtstart", begin)
                            put("duration", "PT1H")
                            rule?.let { put("rrule", it) }
                            extra?.let { put("rdate", it) }
                            put("eventTimezone", "UTC")
                        })!!
                    try {
                        fun seriesRefs() = list(records(run("calendar.read", window)))
                            .filter { it.getString("title") == "KeeCo series" }.map { it.getString("ref") }
                        val each = seriesRefs()
                        assertEquals(3, each.size)
                        assertEquals("completed", run("event.delete", JSONObject().put("ref", each[1])).getString("status"))
                        assertEquals(listOf(each[0], each[2]), seriesRefs())
                    } finally { context.contentResolver.delete(series, null, null) }
                }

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
                // The picker reopens where it was last left.
                fun chooseFolder() = awaitCondition {
                    val window = automation.rootInActiveWindow
                    fun tap(text: String) = window?.findAccessibilityNodeInfosByText(text)?.filter { it.text?.toString().equals(text, true) }
                        ?.firstNotNullOfOrNull { found -> generateSequence(found) { it.parent }.take(4).firstOrNull { it.isClickable && it.isEnabled } }?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
                    val inside = window?.findAccessibilityNodeInfosByText("Files in KeeCoFolder")?.isNotEmpty() == true
                    val done = tap("ALLOW")
                    if (!done && !(inside && tap("USE THIS FOLDER")) && !inside && !tap("KeeCoFolder")) tap("Documents")
                    if (!done) SystemClock.sleep(500)
                    done
                }
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                native.call("folders.session", JSONObject().put("accountScope", "acceptance-owner")
                    .put("expiresAt", System.currentTimeMillis() + 120000L).toString())
                val picking = start(native, "folder.grant", JSONObject())
                chooseFolder()
                val folder = settle(native, automation, picking)
                assertEquals("completed", JSONObject(native.call("release", JSONObject().put("id", picking).toString())).getString("value"))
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

                // A cancelled task cannot acquire a grant when the system picker returns later.
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                val abandoned = start(native, "folder.grant", JSONObject())
                awaitCondition { automation.rootInActiveWindow?.packageName?.let { it.toString() != context.packageName } == true }
                assertEquals("pending", JSONObject(native.call("release", JSONObject().put("id", abandoned).toString())).getString("value"))
                chooseFolder()
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
                assertEquals(0, records(run("folders.read", JSONObject().put("limit", 10), emptyArray())).length())
                assertTrue(context.contentResolver.persistedUriPermissions.isEmpty())

                assertTrue(JSONObject(native.call("start", JSONObject().put("action", "alarm.set")
                    .put("accountScope", "acceptance-owner").put("input", JSONObject()).toString())).has("error"))
                assertEquals(0, records(run("alarms.read", JSONObject().put("limit", 10))).length())

                val access = list(run("access.read", JSONObject(), emptyArray()).getJSONObject("data").getJSONArray("access")).associate { it.getString("permission") to it.getString("state") }
                assertEquals(setOf("calendar", "contacts", "photos", "location", "sms", "calls", "notifications", "notification-access", "alarms", "settings-write", "do-not-disturb", "usage", "music", "bluetooth", "bluetooth-scan", "camera", "microphone", "motion"), access.keys)
                assertTrue(access.toString(), listOf("calendar", "contacts", "photos", "sms", "usage", "music", "alarms", "notifications").all { access[it] == "granted" })
                assertEquals("opened", run("access.request", JSONObject().put("permission", "calendar"), emptyArray()).getString("status"))
                awaitCondition { automation.rootInActiveWindow?.packageName?.toString() == "com.android.settings" }
                automation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                awaitCondition { scenario.state == Lifecycle.State.RESUMED }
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
                native.call("share.session", JSONObject().put("accountScope", "acceptance-owner")
                    .put("expiresAt", System.currentTimeMillis() + 60000L).toString())
                fun shared() = JSONObject(native.call("describe", "{}")).getJSONObject("value").optBoolean("shared")
                assertTrue(!shared())
                assertEquals("share_unavailable", run("share.receive", JSONObject(), emptyArray()).optString("code"))
                val target = "${context.packageName}/${MainActivity::class.java.name}"
                shell("am start -n $target -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT shared-words")
                awaitCondition { shared() }
                assertEquals("shared-words", run("share.receive", JSONObject(), emptyArray()).getJSONObject("data").getString("text"))
                assertTrue(!shared())
                val image = context.contentResolver.query(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, arrayOf("_id"), "_display_name = ?", arrayOf("keeco-device-test.png"), null)!!.use { it.moveToFirst(); it.getLong(0) }
                shell("am start -n $target -a android.intent.action.SEND -t image/png --grant-read-uri-permission --eu android.intent.extra.STREAM content://media/external/images/media/$image")
                awaitCondition { shared() }
                val file = run("share.receive", JSONObject(), emptyArray()) { head = bytes(it) }
                assertEquals(file.toString(), "image/png", file.optString("mediaType")); assertEquals("keeco-device-test.png", file.getString("name"))
                assertEquals("PNG", String(head, 1, 3, Charsets.US_ASCII))
                // A sender cannot point KeeCo at KeeCo's own files.
                shell("am start -n $target -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM content://${context.packageName}.fileprovider/exports/x")
                awaitCondition { shared() }
                assertEquals("permission_denied", run("share.receive", JSONObject(), emptyArray()).optString("code"))
                assertTrue(!shared())

                val near = run("location.read", JSONObject().put("approximate", true))
                assertEquals(near.toString(), "completed", near.getString("status"))

                // Stands in for the Shizuku binding only: the same shell identity runs the switch, so this
                // establishes what the facility does with a ready lane, not the binding itself.
                var writes = 0
                val client = object : KeecoPrivilegedSettings {
                    override var session = "first"
                    override fun write(session: String, key: String, value: Boolean, beforeWrite: () -> Unit): Boolean {
                        if (session != this.session || key != "display.dark-mode") return false
                        beforeWrite()
                        writes++
                        shell("cmd uimode night ${if (value) "yes" else "no"}")
                        return true
                    }
                }
                KeecoDeviceSettings.privileged = client
                val switch = JSONObject().put("key", "display.dark-mode").put("value", true)
                assertEquals("cancelled", run("settings.set", switch, arrayOf("取消"), approved = true).getString("status"))
                val stale = start(native, "settings.set", switch, true)
                awaitCondition { automation.rootInActiveWindow?.findAccessibilityNodeInfosByText("Shizuku")?.isNotEmpty() == true }
                client.session = "reconnected"
                assertEquals("settings_panel_required", settle(native, automation, stale, "继续").getString("code"))
                native.call("release", JSONObject().put("id", stale).toString())
                assertEquals(0, writes)
                val dark = run("settings.set", switch, approved = true)
                assertEquals(1, writes)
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
