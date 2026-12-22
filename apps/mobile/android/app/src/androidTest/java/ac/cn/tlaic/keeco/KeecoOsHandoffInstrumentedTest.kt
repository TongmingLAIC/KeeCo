package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import android.accessibilityservice.AccessibilityService
import android.content.ContentUris
import android.content.ContentValues
import android.os.Build
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.Calendar
import java.util.UUID

/** A disposable AOSP emulator only. Uses the clock, calendar, contacts and documents providers on that image. */
@RunWith(AndroidJUnit4::class)
class KeecoOsHandoffInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val resolver get() = context.contentResolver
    private val ui get() = instrumentation.uiAutomation
    private lateinit var activity: ActivityScenario<MainActivity>
    private lateinit var native: KeecoDeviceFacilities
    private val marker = "KeeCo-" + UUID.randomUUID().toString().take(7)
    private val payload = Base64.encodeToString(marker.toByteArray(), Base64.NO_WRAP)
    private val filename = "$marker.txt"
    private val actions get() = JSONObject(native.call("describe", "{}")).getJSONObject("value").getJSONArray("actions")

    @Before fun begin() {
        assumeTrue(context.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64")
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        activity = ActivityScenario.launch(MainActivity::class.java)
        native = KeecoDeviceFacilities(context)
    }
    @After fun close() {
        if (::native.isInitialized) native.call("close", "{}")
        if (::activity.isInitialized) activity.close()
    }

    private fun evidence(name: String) {
        if (InstrumentationRegistry.getArguments().getString("screenshots") != "1") return
        SystemClock.sleep(550)
        val image = checkNotNull(ui.takeScreenshot())
        try {
            java.io.File(context.cacheDir, "$name.png").outputStream().use {
                check(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally { image.recycle() }
    }

    private fun receipt(action: String, result: JSONObject) {
        if (InstrumentationRegistry.getArguments().getString("screenshots") != "1") return
        val summary = result.optString("status") + result.optString("code").let { if (it.isEmpty()) "" else " $it" }
        instrumentation.sendStatus(0, android.os.Bundle().apply {
            putString("stream", "\n$action $summary ref=${result.has("ref")}\n")
        })
    }

    private fun pollUntil(label: String, done: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 12000
        do {
            if (done()) return
            SystemClock.sleep(100)
        } while (SystemClock.elapsedRealtime() < deadline)
        error("$label timed out: " + ui.rootInActiveWindow?.packageName)
    }
    private fun click(node: AccessibilityNodeInfo?) = node?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
    private fun trusted(action: String, input: JSONObject, displayed: String, calendar: String? = null): JSONObject {
        fun invoke(operation: String, payload: JSONObject): JSONObject {
            val result = TrustedHostHolder.invokeIfHeld(operation, payload.toString())!!.get(30, java.util.concurrent.TimeUnit.SECONDS)
            check(result.ok)
            return JSONObject(result.result as Map<*, *>)
        }
        pollUntil("trusted owner") {
            activity.state == Lifecycle.State.RESUMED && TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY
        }
        val start = invoke("device.start", JSONObject().put("action", action).put("input", input))
        assertTrue("$action: $start", start.has("id"))
        val handle = JSONObject().put("id", start.getString("id"))
        var seen = false
        var result = JSONObject()
        try {
            pollUntil(action) {
                result = invoke("device.poll", handle)
                if (result.optString("status") != "pending") return@pollUntil true
                val root = ui.rootInActiveWindow
                if (!seen && root?.packageName == context.packageName && root.findAccessibilityNodeInfosByText(displayed).isNotEmpty()) {
                    root.findAccessibilityNodeInfosByViewId("android:id/button1").firstOrNull()?.let {
                        if (calendar != null) chooseCalendar(calendar)
                        evidence(action)
                        seen = click(ui.rootInActiveWindow?.findAccessibilityNodeInfosByViewId("android:id/button1")?.firstOrNull())
                    }
                }
                false
            }
            assertTrue("$action missing confirmation: $result", seen)
            if (action == "event.create") receipt("trusted event.create", result)
            return result
        } finally { invoke("device.cancel", handle) }
    }

    private fun runJob(
        action: String, input: JSONObject = JSONObject(), approved: Boolean = true, confirm: String? = null,
        cancel: Boolean = false, beforeClick: () -> Unit = {}
    ): JSONObject {
        pollUntil("foreground") { activity.state == Lifecycle.State.RESUMED }
        val request = JSONObject().put("action", action).put("input", input).put("approved", approved).put("accountScope", marker)
        val params = JSONObject().put("id", JSONObject(native.call("start", request.toString())).getInt("value"))
        var result = JSONObject()
        var seen = false
        try {
            if (action == "file.export" || action == "file.share") {
                native.call("append", JSONObject(params.toString()).put("offset", 0).put("data", payload).toString())
                native.call("present", JSONObject(params.toString()).put("name", filename).put("mediaType", "text/plain").toString())
            }
            pollUntil(action) {
                result = JSONObject(native.call("poll", params.toString())).getJSONObject("value")
                if (result.getString("status") != "pending") return@pollUntil true
                val root = ui.rootInActiveWindow ?: return@pollUntil false
                when (root.packageName?.toString()) {
                    "com.android.permissioncontroller" -> {
                        check(action in listOf("access.request", "calendar.read", "contacts.read"))
                        click(root.findAccessibilityNodeInfosByViewId("com.android.permissioncontroller:id/permission_allow_button").firstOrNull())
                    }
                    context.packageName -> if (!seen && confirm != null && root.findAccessibilityNodeInfosByText(confirm).isNotEmpty()) {
                        val id = if (cancel) "android:id/button2" else "android:id/button1"
                        root.findAccessibilityNodeInfosByViewId(id).firstOrNull()?.let {
                            beforeClick()
                            seen = click(it)
                        }
                    }
                    "com.android.documentsui" -> {
                        if (action == "file.export" && !seen) seen = click(root.findAccessibilityNodeInfosByViewId("android:id/button1").firstOrNull())
                        if (action == "file.pick" && !seen) {
                            val title = root.findAccessibilityNodeInfosByViewId("android:id/title")
                                .firstOrNull { it.text?.toString() == filename }
                            val item = title?.let { node -> generateSequence(node) { it.parent }
                                .firstOrNull { it.viewIdResourceName == "com.android.documentsui:id/item_root" } }
                            if (item != null) {
                                SystemClock.sleep(250)
                                seen = click(item)
                            }
                        }
                    }
                }
                false
            }
            if (confirm != null) assertTrue("$action expected sheet: $result", seen)
            if (action == "event.create") receipt(action, result)
            if (action == "file.pick") {
                val read = native.call("read", JSONObject(params.toString()).put("offset", 0).toString())
                assertEquals(payload, JSONObject(read).getString("value"))
            }
            return result
        } finally { native.call("release", params.toString()) }
    }
    private var clockOp = 0
    private fun returnFrom(packageName: String) {
        pollUntil("open $packageName") { ui.rootInActiveWindow?.packageName == packageName }
        SystemClock.sleep(350)
        if (packageName == "com.android.deskclock") evidence(if (++clockOp == 1) "system-alarm" else "system-timer")
        if (packageName == "com.android.intentresolver") evidence("system-share")
        ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
        pollUntil("return") { activity.state == Lifecycle.State.RESUMED && ui.rootInActiveWindow?.packageName == context.packageName }
    }

    private fun mediaJob(action: String, input: JSONObject, expected: String?) {
        assumeTrue(InstrumentationRegistry.getArguments().getString("syntheticMedia") == "1")
        val request = JSONObject().put("action", action).put("input", input).put("approved", true)
        val params = JSONObject().put("id", JSONObject(native.call("start", request.toString())).getInt("value")).toString()
        var result = JSONObject()
        var step = 0
        var lastState = ""
        try {
            val deadline = SystemClock.elapsedRealtime() + 25000
            do {
                result = JSONObject(native.call("poll", params)).getJSONObject("value")
                if (result.getString("status") != "pending") break
                SystemClock.sleep(250)
                val root = ui.rootInActiveWindow ?: continue
                val pkg = root.packageName?.toString() ?: continue
                fun button(id: String) = root.findAccessibilityNodeInfosByViewId(id).firstOrNull { it.isEnabled }
                fun tap(id: String) = click(button(id))
                lastState = pkg
                when (pkg) {
                    "com.android.permissioncontroller" -> {
                        if (root.findAccessibilityNodeInfosByText("location").isNotEmpty()) tap("$pkg:id/permission_deny_button")
                        else tap("$pkg:id/permission_allow_foreground_only_button") || tap("$pkg:id/permission_allow_button")
                    }
                    context.packageName -> if (action == "audio.record" && root.findAccessibilityNodeInfosByText("正在录音").isNotEmpty()) {
                        if (step == 0) {
                            SystemClock.sleep(1100)
                            evidence("audio")
                            if (tap(if (expected != null) "android:id/button1" else "android:id/button2")) step++
                        }
                    }
                    "com.android.camera2" -> {
                        if (button("$pkg:id/confirm_button") != null) {
                            evidence("capture-" + input.getString("kind"))
                            if (tap("$pkg:id/confirm_button")) continue
                        }
                        if (step == 0 && button("$pkg:id/shutter_button") != null) {
                            SystemClock.sleep(1200)
                            if (tap("$pkg:id/shutter_button")) step++
                        } else if (input.optString("kind") == "video" && step == 1) {
                            SystemClock.sleep(1500)
                            if (tap("$pkg:id/shutter_button")) step++
                        } else tap("$pkg:id/done_button")
                    }
                    "com.android.systemui" -> if (action == "screen.record") {
                        if (step == 0) {
                            if (button("$pkg:id/screen_share_mode_options") != null) {
                                evidence("screen-consent")
                                if (tap("$pkg:id/screen_share_mode_options")) step++
                            }
                        } else if (step == 1) {
                            val option = root.findAccessibilityNodeInfosByText("entire screen").firstOrNull()
                            if (option != null && click(generateSequence(option) { it.parent }.firstOrNull { it.isClickable })) step++
                        } else tap("android:id/button1")
                    }
                }
            } while (SystemClock.elapsedRealtime() < deadline)
            val message = "$action $step $result $lastState"
            assertEquals(message, if (expected == null) "cancelled" else "completed", result.getString("status"))
            if (expected != null) {
                assertEquals(message, expected, result.getString("mediaType"))
                assertTrue(result.getInt("sizeBytes") in 1..16 * 1024 * 1024)
            }
        } finally { native.call("release", params) }
    }

    @Test fun syntheticAudioCanFinishEarlyOrBeDiscarded() {
        mediaJob("audio.record", JSONObject().put("seconds", 60), "audio/mp4")
        mediaJob("audio.record", JSONObject().put("seconds", 60), null)
    }
    @Test fun syntheticPhotoUsesSystemCamera() = mediaJob("camera.capture", JSONObject().put("kind", "photo"), "image/jpeg")
    @Test fun syntheticVideoUsesSystemCamera() = mediaJob("camera.capture", JSONObject().put("kind", "video"), "video/mp4")
    @Test fun syntheticDisplayUsesSystemProjection() = mediaJob("screen.record", JSONObject().put("seconds", 2), "video/mp4")

    @Test fun realClockReceivesAlarmAndTimer() {
        assertFalse(actions.toString().contains("alarm.set"))
        assertTrue(actions.toString().contains("clock.alarm"))
        assertTrue(actions.toString().contains("timer.start"))
        val future = Calendar.getInstance().apply { add(Calendar.HOUR_OF_DAY, 9) }
        val alarm = JSONObject().put("label", marker).put("hour", future[Calendar.HOUR_OF_DAY]).put("minute", future[Calendar.MINUTE])
        assertEquals("opened", trusted("clock.alarm", alarm, marker).getString("status"))
        returnFrom("com.android.deskclock")
        assertEquals("opened", runJob("timer.start", JSONObject().put("seconds", 36000).put("label", marker)).getString("status"))
        returnFrom("com.android.deskclock")
        assertTrue(KeecoDeviceNotifications.alarms(context, marker).isEmpty())
    }

    @Test fun filePickerAndSystemShare() {
        assertEquals("completed", runJob("file.export").getString("status"))
        assertEquals(filename, runJob("file.pick").getString("name"))
        assertEquals("opened", runJob("file.share").getString("status"))
        returnFrom("com.android.intentresolver")
    }

    @Test fun partialMediaAccessFiltersTheSystemProviderAndFetch() {
        assumeTrue(Build.VERSION.SDK_INT >= 33)
        fun given(vararg grants: String) = object : android.content.ContextWrapper(context) {
            override fun checkSelfPermission(permission: String) = if (permission in grants)
                android.content.pm.PackageManager.PERMISSION_GRANTED else android.content.pm.PackageManager.PERMISSION_DENIED
        }
        val images = android.Manifest.permission.READ_MEDIA_IMAGES
        val videos = android.Manifest.permission.READ_MEDIA_VIDEO
        val imageOnly = given(images)
        val videoOnly = given(videos)
        assertEquals("limited", KeecoDeviceAccess.state(imageOnly, "photos"))
        assertEquals("limited", KeecoDeviceAccess.state(videoOnly, "photos"))
        assertEquals("granted", KeecoDeviceAccess.state(given(images, videos), "photos"))
        if (Build.VERSION.SDK_INT >= 34) {
            val selected = android.Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            assertEquals("limited", KeecoDeviceAccess.state(given(selected), "photos"))
            assertEquals("limited", KeecoDeviceAccess.state(given(images, selected), "photos"))
            assertEquals("limited", KeecoDeviceAccess.state(given(videos, selected), "photos"))
        }
        val all = JSONObject().put("limit", 100)
        val fixtures = mutableListOf<android.net.Uri>()
        val photos = android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        val movies = android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        try {
            fun insert(collection: android.net.Uri, type: String, folder: String, name: String) {
                fixtures += checkNotNull(resolver.insert(collection, ContentValues().apply {
                    put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(android.provider.MediaStore.MediaColumns.MIME_TYPE, type)
                    put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, "$folder/$marker")
                }))
            }
            // The app owns both fixtures, so an unfiltered Files query would expose both regardless of grants.
            insert(photos, "image/jpeg", "Pictures", "$marker.jpg")
            insert(movies, "video/mp4", "Movies", "$marker.mp4")
            for ((permitted, denied, kind) in listOf(Triple(imageOnly, videoOnly, "photo"), Triple(videoOnly, imageOnly, "video"))) {
                val result = KeecoDeviceData(permitted, "photos.read", all).perform()
                val records = result.getJSONArray("records")
                assertTrue(records.length() > 0)
                for (index in 0 until records.length()) assertEquals(kind, records.getJSONObject(index).getString("kind"))
                val fetch = JSONObject().put("ref", records.getJSONObject(0).getString("ref"))
                assertFalse(KeecoDeviceData(denied, "photo.fetch", fetch).granted)
                val wrong = KeecoDeviceData(denied, "photos.read", JSONObject().put("kind", kind).put("limit", 10))
                assertFalse(wrong.granted)
                assertTrue(wrong.permissions.isEmpty())
                val albums = KeecoDeviceData(permitted, "albums.read", all).perform().getJSONArray("records")
                val match = (0 until albums.length()).map { albums.getJSONObject(it) }.single { it.getString("title") == marker }
                assertEquals(1, match.getInt("count"))
            }
        } finally {
            fixtures.forEach { resolver.delete(it, null, null) }
        }
    }

    @Test fun approvalsApplyOnlyToExactRequests() {
        assertEquals("completed", runJob("notifications.read").getString("status"))
        val input = JSONObject().put("cursor", "1").put("limit", 1)
        assertEquals("cancelled", runJob("contacts.read", input, confirm = "读取", cancel = true).getString("status"))
        assertTrue(JSONObject(native.call("start", """{"action":"alarm.set","input":{},"accountScope":"fixture","approved":true}""")).has("error"))
    }

    private fun insertCalendar(account: String, writable: Boolean = true, storeEvents: Boolean = true): android.net.Uri {
        val uri = Calendars.CONTENT_URI.buildUpon().appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, account).appendQueryParameter(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL).build()
        val created = checkNotNull(resolver.insert(uri, ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, account)
            put(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            put(Calendars.NAME, account)
            put(Calendars.OWNER_ACCOUNT, account)
            put(Calendars.CALENDAR_DISPLAY_NAME, "工作")
            put(Calendars.CALENDAR_ACCESS_LEVEL, if (writable) Calendars.CAL_ACCESS_OWNER else Calendars.CAL_ACCESS_READ)
            put(Calendars.VISIBLE, 1)
            put(Calendars.SYNC_EVENTS, if (storeEvents) 1 else 0)
        }))
        return ContentUris.withAppendedId(uri, ContentUris.parseId(created))
    }

    private fun chooseCalendar(account: String) {
        val root = checkNotNull(ui.rootInActiveWindow)
        assertFalse(root.findAccessibilityNodeInfosByViewId("android:id/button1").single().isEnabled)
        assertTrue(root.findAccessibilityNodeInfosByText("readonly@example.org").isEmpty())
        assertTrue(root.findAccessibilityNodeInfosByText("disabled@example.org").isEmpty())
        assertTrue(click(root.findAccessibilityNodeInfosByText(account).single()))
        pollUntil("calendar selected") {
            ui.rootInActiveWindow?.findAccessibilityNodeInfosByViewId("android:id/button1")?.firstOrNull()?.isEnabled == true
        }
    }

    @Test fun calendarChoiceIsExplicitAndBoundToTheReviewedAccount() {
        requireRuntime("calendar")
        val description = JSONObject(native.call("describe", "{}")).getJSONObject("value")
        assertTrue(description.getBoolean("calendarChooser"))
        val begin = 1893488400000L
        val event = JSONObject().put("title", "项目周会").put("location", "会议室 A").put("notes", "确认交付时间")
            .put("startMs", begin).put("endMs", begin + 3600000)
        val first = "personal@example.org"
        val second = "team@example.org"
        val local = mutableListOf<android.net.Uri>()
        fun events() = resolver.query(Events.CONTENT_URI, arrayOf(Events.CALENDAR_ID, Events._ID),
            "${Events.TITLE} = ? AND ${Events.DELETED} = 0", arrayOf("项目周会"), null)!!.use { rows ->
            buildList { while (rows.moveToNext()) add(rows.getLong(0) to rows.getLong(1)) }
        }
        try {
            local += insertCalendar("readonly@example.org", false)
            local += insertCalendar("disabled@example.org", storeEvents = false)
            assertEquals("calendar_unavailable", runJob("event.create", event).getString("code"))
            local += insertCalendar(first)
            val request = JSONObject(event.toString()).put("chooseOnDevice", true)
            assertEquals("cancelled", runJob("event.create", request, confirm = "选择日历", cancel = true) {
                chooseCalendar(first)
            }.getString("status"))
            assertTrue(events().isEmpty())
            val once = KeecoEventCreation(context, event) { error("must reconfirm") }
            assertTrue(once.prepare(true))
            local += insertCalendar(second)
            assertEquals("target_changed", assertThrows(KeecoDeviceData.Refused::class.java) { once.perform() }.code)
            assertEquals("cancelled", runJob("event.create", event, confirm = "选择日历", cancel = true) {
                evidence("calendar-unselected")
            }.getString("status"))
            assertTrue(events().isEmpty())
            val created = runJob("event.create", event, confirm = "选择日历") {
                chooseCalendar(second)
                evidence("calendar-selected")
            }
            assertEquals(created.toString(), "completed", created.getString("status"))
            assertEquals(2, created.length())
            val saved = events().single()
            assertEquals(ContentUris.parseId(local.last()), saved.first)
            assertEquals("${saved.second}|$begin", created.getString("ref"))
            instrumentation.sendStatus(0, android.os.Bundle().apply {
                putString("stream", "\nCalendarContract readback: one event in the second calendar, ID and start match the receipt.\n")
            })
            assertEquals("target_changed", runJob("event.create", event, confirm = "选择日历") {
                chooseCalendar(second)
                assertEquals(1, resolver.update(local.last(), ContentValues().apply {
                    put(Calendars.CALENDAR_DISPLAY_NAME, "改名后的日历")
                }, null, null))
            }.getString("code"))
            assertEquals(listOf(saved), events())
            val whole = JSONObject().put("title", "项目周会").put("startAt", "2030-01-01T00:00:00+08:00")
                .put("endAt", "2030-01-02T00:00:00+08:00").put("startMs", 1893427200000L)
                .put("endMs", 1893513600000L).put("allDay", true)
            val allDay = runJob("event.create", whole, confirm = "全天") { chooseCalendar(first) }
            assertTrue(allDay.toString(), allDay.getString("ref").endsWith("|1893456000000"))
            assertEquals(2, events().size)
            for (bad in listOf(whole.put("chooseOnDevice", false), JSONObject(event.toString()).put("calendarId", saved.first),
                JSONObject(event.toString()).put("repeat", "daily"))) {
                assertEquals("failed", runJob("event.create", bad).getString("status"))
            }
            assertEquals(2, events().size)
            val pending = KeecoEventCreation(context, event) { resolver.delete(local.last(), null, null) }
            assertFalse(pending.prepare(false))
            pending.select(pending.choices.indexOfFirst { it.second == second })
            assertEquals("write_unverified", assertThrows(KeecoDeviceData.Refused::class.java) { pending.perform() }.code)
            assertEquals("target_changed", assertThrows(KeecoDeviceData.Refused::class.java) { pending.perform() }.code)
            assertEquals(1, events().size)
        } finally {
            local.forEach { resolver.delete(it, null, null) }
        }
    }

    @androidx.test.filters.SdkSuppress(minSdkVersion = 36, maxSdkVersion = 36)
    @Test fun brokenCalendarAliasDoesNotMaskAvailableEditors() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("editorProof") == "isolated")
        assumeTrue(Build.FINGERPRINT == "Android/sdk_phone64_arm64/emu64a:16/BE2A.250530.026.D1/13818094:userdebug/test-keys")
        val testPackage = context.packageName + ".test"
        val calendar = JSONObject().put("title", "KeeCo 日历交接验收").put("location", "会议室 B").put("notes", "测试草稿")
            .put("startMs", 1893488400000L).put("endMs", 1893492000000L)
        fun denied() {
            for (permission in KeecoDeviceAccess.runtime("calendar"))
                assertEquals(android.content.pm.PackageManager.PERMISSION_DENIED, context.checkSelfPermission(permission))
        }
        fun configure(count: Int) {
            val component = "$testPackage/ac.cn.tlaic.keeco.CalendarFixtureEditor\$Configure"
            android.os.ParcelFileDescriptor.AutoCloseInputStream(
                ui.executeShellCommand("am broadcast -n $component --ei count $count")
            ).use { it.readBytes() }
            pollUntil("calendar fixture $count") {
                val targets = context.packageManager.queryIntentActivities(KeecoEditors.calendar(),
                    android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)
                targets.count { it.activityInfo.packageName == testPackage } == count &&
                    targets.any { it.activityInfo.name == "com.android.calendar.EditEventActivity" }
            }
        }
        fun available() = actions.let { list -> (0 until list.length()).any { list.getString(it) == "calendar.create" } }
        fun draft() = runJob("calendar.create", calendar, approved = false).also { receipt("calendar.create", it) }
        fun returned() {
            ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
            pollUntil("back in KeeCo") { activity.state == Lifecycle.State.RESUMED }
            denied()
        }
        denied()
        try {
            configure(0)
            assertFalse(available())
            val missing = draft()
            assertEquals("failed", missing.getString("status"))
            assertEquals("handler_unavailable", missing.getString("code"))
            denied()

            configure(1)
            assertTrue(available())
            assertEquals("opened", draft().getString("status"))
            pollUntil("fixture checked URI, type, timestamps and content") {
                val view = ui.rootInActiveWindow
                view?.packageName == testPackage && view.findAccessibilityNodeInfosByText("已核对起止时间与字段").isNotEmpty()
            }
            evidence("calendar-single")
            returned()

            configure(2)
            assertTrue(available())
            val chooser = checkNotNull(KeecoEditors.resolve(context, KeecoEditors.calendar()))
            assertEquals(android.content.Intent.ACTION_CHOOSER, chooser.action)
            val excluded = chooser.getParcelableArrayExtra(android.content.Intent.EXTRA_EXCLUDE_COMPONENTS, android.content.ComponentName::class.java)
            assertTrue(excluded.orEmpty().any { it.className == "com.android.calendar.EditEventActivity" })
            assertEquals("opened", draft().getString("status"))
            pollUntil("system chooser") {
                val view = ui.rootInActiveWindow
                view != null && view.packageName != context.packageName && view.packageName != testPackage &&
                    view.findAccessibilityNodeInfosByText("Test A").isNotEmpty() &&
                    view.findAccessibilityNodeInfosByText("Test B").isNotEmpty()
            }
            evidence("calendar-multiple")
            returned()
        } finally { configure(0) }
        assertFalse(available())
        denied()
    }

    @Test fun calendarAndSmsHandOffDraftsOnlyToAvailableEditors() {
        val mode = InstrumentationRegistry.getArguments().getString("editorProof")
        assumeTrue(mode in listOf("sms", "calendar", "absent"))
        val available = mode != "absent"
        val described = actions.let { array -> (0 until array.length()).map { array.getString(it) } }
        val title = "项目评审"
        val calendar = JSONObject().put("title", title).put("location", "会议室 B")
            .put("startMs", 1893488400000L).put("endMs", 1893492000000L)
        val body = "周五下午三点讨论项目进度。"
        val sms = JSONObject().put("body", body).put("recipients", JSONArray().put("+12025550143"))
        fun show(action: String, input: JSONObject, editor: String, shown: String) {
            assertEquals(available, action in described)
            val result = runJob(action, input, approved = false)
            instrumentation.sendStatus(0, android.os.Bundle().apply {
                putString("stream", "\n$action supported=$available $result\n")
            })
            if (!available) {
                assertEquals(result.toString(), "failed", result.getString("status"))
                assertEquals("handler_unavailable", result.getString("code"))
                return
            }
            assertEquals(result.toString(), "opened", result.getString("status"))
            pollUntil(editor) {
                val window = ui.rootInActiveWindow
                window?.packageName == editor && window.findAccessibilityNodeInfosByText(shown).isNotEmpty()
            }
            evidence(action)
            repeat(4) {
                if (ui.rootInActiveWindow?.packageName in setOf(context.packageName, "com.android.launcher3")) return
                val discard = ui.rootInActiveWindow?.findAccessibilityNodeInfosByText("Discard")?.firstOrNull {
                    it.isClickable && it.text?.toString()?.equals("Discard", true) == true
                }
                if (discard == null) ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK) else click(discard)
                SystemClock.sleep(650)
            }
            pollUntil("left editor") {
                ui.rootInActiveWindow?.packageName in setOf(context.packageName, "com.android.launcher3")
            }
        }
        val local = if (available && mode != "sms") {
            requireRuntime("calendar")
            insertCalendar("meeting@example.org")
        } else null
        try {
            if (mode != "sms") show("calendar.create", calendar, "com.android.calendar", title)
            if (local != null) resolver.query(Events.CONTENT_URI, arrayOf(Events._ID), "${Events.TITLE} = ?", arrayOf(title), null)!!.use {
                assertEquals(0, it.count)
            }
            if (mode == "sms" || mode == "absent") show("sms.compose", sms, "com.android.messaging", body)
        } finally {
            if (local != null) resolver.delete(local, null, null)
        }
    }

    @Test fun trustedCalendarChooserSavesOnlyTheSelectedAccount() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("calendarChooser") == "1")
        requireRuntime("calendar")
        val local = mutableListOf<android.net.Uri>()
        try {
            local += insertCalendar("home@example.org")
            local += insertCalendar("office@example.org")
            val input = JSONObject().put("title", "项目评审").put("startAt", "2030-01-03T13:30:00Z")
                .put("endAt", "2030-01-03T14:30:00Z").put("location", "会议室 B").put("chooseOnDevice", true)
            val result = trusted("event.create", input, "项目评审", "office@example.org")
            assertEquals(result.toString(), "completed", result.getString("status"))
            val id = result.getString("ref").substringBefore('|').toLong()
            resolver.query(ContentUris.withAppendedId(Events.CONTENT_URI, id), arrayOf(Events.CALENDAR_ID, Events.TITLE), null, null, null)!!.use {
                assertTrue(it.moveToFirst())
                assertEquals(ContentUris.parseId(local.last()), it.getLong(0))
                assertEquals("项目评审", it.getString(1))
            }
        } finally {
            local.forEach { resolver.delete(it, null, null) }
        }
    }

    @Test fun localCalendarChangesRequireReviewAndRejectStaleEvents() {
        val begin = 1893463200000L
        val range = JSONObject().put("startMs", begin).put("endMs", begin + 86400000).put("limit", 10)
        assertEquals("completed", runJob("calendar.read", range).getString("status"))
        requireRuntime("calendar")
        val local = Calendars.CONTENT_URI.buildUpon().appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, marker).appendQueryParameter(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL).build()
        val account = ContentUris.parseId(resolver.insert(local, ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, marker)
            put(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            put(Calendars.NAME, marker)
            put(Calendars.OWNER_ACCOUNT, marker)
            put(Calendars.CALENDAR_DISPLAY_NAME, "工作")
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.VISIBLE, 1)
            put(Calendars.SYNC_EVENTS, 1)
        })!!)
        try {
            val event = JSONObject().put("title", "项目例会").put("startMs", begin).put("endMs", begin + 3600000)
            val created = runJob("event.create", event)
            val ref = created.getString("ref")
            val id = ref.substringBefore('|').toLong()
            val change = JSONObject().put("ref", ref).put("startMs", begin + 7200000).put("endMs", begin + 10800000)
            assertEquals("failed", runJob("event.update", JSONObject().put("ref", ref)).getString("status"))
            assertEquals("failed", runJob("event.update", JSONObject().put("ref", ref).put("startMs", begin)).getString("status"))
            assertTrue(KeecoRecordChange(context, "event.update", change).scope.isNotBlank())
            assertEquals("cancelled", runJob("event.update", change, confirm = "项目例会", cancel = true).getString("status"))
            val stamp = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
                .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }
            val moved = trusted("event.update", JSONObject().put("ref", ref)
                .put("startAt", stamp.format(java.util.Date(begin + 7200000)))
                .put("endAt", stamp.format(java.util.Date(begin + 10800000))), "项目例会")
            assertEquals(moved.toString(), "completed", moved.getString("status"))
            val updated = moved.getString("ref")
            assertEquals(id.toString() + "|" + (begin + 7200000), updated)
            assertTrue(runJob("calendar.read", range).toString().contains(updated))
            assertEquals("target_changed", runJob("event.update", change).getString("code"))
            val editor = JSONObject().put("ref", updated).put("location", "A")
            val conflict = runJob("event.update", editor, confirm = "项目例会") {
                assertEquals(1, resolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, id),
                    ContentValues().apply { put(Events.EVENT_LOCATION, "B") }, null, null))
            }
            assertEquals("target_changed", conflict.getString("code"))
            val deletion = JSONObject().put("ref", updated)
            val staleDelete = runJob("event.delete", deletion, confirm = "项目例会") {
                assertEquals(1, resolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, id),
                    ContentValues().apply { put(Events.TITLE, "已改名的例会") }, null, null))
            }
            assertEquals("target_changed", staleDelete.getString("code"))
            assertEquals("completed", runJob("event.delete", deletion, confirm = "已改名的例会").getString("status"))
            val series = resolver.insert(Events.CONTENT_URI, ContentValues().apply {
                put(Events.CALENDAR_ID, account)
                put(Events.TITLE, "系列")
                put(Events.DTSTART, begin)
                put(Events.EVENT_TIMEZONE, "UTC")
                put(Events.DURATION, "PT1H")
                put(Events.RRULE, "FREQ=DAILY;COUNT=2")
            })!!
            val repeating = JSONObject().put("ref", ContentUris.parseId(series).toString() + "|" + begin).put("title", "拒绝")
            assertEquals("failed", runJob("event.update", repeating).getString("status"))
            val midnight = begin / 86400000 * 86400000
            val allDay = runJob("event.create", JSONObject().put("title", "全天").put("allDay", true)
                .put("startMs", midnight).put("endMs", midnight + 86400000))
            assertEquals("failed", runJob("event.update", change.put("ref", allDay.getString("ref"))).getString("status"))
        } finally {
            resolver.delete(ContentUris.withAppendedId(local, account), null, null)
        }
    }

    // Only a disposable, pre-seeded AVD. All three images are owned by shell, not by the
    // application, so scoped storage cannot make a denied permission appear to work.
    private fun libraryFixture() {
        assumeTrue(Build.VERSION.SDK_INT >= 34 &&
            InstrumentationRegistry.getArguments().getString("libraryFixture") == "1")
    }

    private fun requireRuntime(name: String) {
        if (KeecoDeviceAccess.state(context, name) == "not-determined") {
            val grant = runJob("access.request", JSONObject().put("permission", name))
            assertEquals("granted", grant.getJSONObject("data").getString("state"))
        }
        assertEquals("granted", KeecoDeviceAccess.state(context, name))
    }

    private fun manageRuntime(name: String) {
        val result = runJob("access.request", JSONObject().put("permission", name))
        assertEquals("opened", result.getString("status"))
        pollUntil("manage $name") { ui.rootInActiveWindow?.packageName == "com.android.settings" }
        ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
        pollUntil("returned from settings") { activity.state == Lifecycle.State.RESUMED }
    }

    private fun beginLibrary(action: String, input: JSONObject = JSONObject()): JSONObject {
        pollUntil("foreground") { activity.state == Lifecycle.State.RESUMED }
        val envelope = JSONObject().put("action", action).put("input", input).put("approved", true)
        return JSONObject().put("id", JSONObject(native.call("start", envelope.toString())).getInt("value"))
    }

    private fun collect(action: String, job: JSONObject): JSONObject {
        var result = JSONObject()
        pollUntil(action) {
            result = JSONObject(native.call("poll", job.toString())).getJSONObject("value")
            result.getString("status") != "pending"
        }
        receipt(action, result)
        return result
    }

    private fun clickAncestor(node: AccessibilityNodeInfo?) =
        click(generateSequence(node) { it.parent }.firstOrNull { it.isClickable })

    private fun nodes(id: String) = ui.rootInActiveWindow?.findAccessibilityNodeInfosByViewId(id).orEmpty()

    @Test fun singlePhoneUsesOnlyTheSelectedRow() {
        libraryFixture()
        fun denied() {
            for (permission in KeecoDeviceAccess.runtime("contacts"))
                assertEquals(android.content.pm.PackageManager.PERMISSION_DENIED, context.checkSelfPermission(permission))
        }
        denied()
        selectOneNumber(::denied)
    }

    @Test fun explicitPickerStillWorksWithAnIndependentContactsGrant() {
        libraryFixture()
        requireRuntime("contacts")
        manageRuntime("contacts")
        val provider = android.provider.ContactsContract.Data.CONTENT_URI
        val picker = KeecoContacts.picker().setClass(context, MainActivity::class.java)
        val fake = android.content.Intent().setData(provider)
        assertTrue(runCatching { KeecoContacts.selected(context, picker, fake) }.isFailure)
        val id = checkNotNull(resolver.query(provider, arrayOf("_id"), "data1 = ?", arrayOf("+12025550141"), null))
            .use { check(it.moveToFirst()); it.getLong(0) }
        fake.data = ContentUris.withAppendedId(provider, id)
        assertTrue(runCatching { KeecoContacts.selected(context, picker, fake) }.isFailure)
        selectOneNumber { assertEquals("granted", KeecoDeviceAccess.state(context, "contacts")) }
    }

    private fun selectOneNumber(checkScope: () -> Unit) {
        assertTrue(actions.toString().contains("contact.pick"))
        for (cancel in listOf(true, false)) {
            val job = beginLibrary("contact.pick")
            try {
                fun phone() = ui.rootInActiveWindow?.takeIf { it.packageName == "com.android.contacts" }
                    ?.findAccessibilityNodeInfosByText("0142")?.firstOrNull()
                pollUntil("phone") { phone() != null }
                if (cancel) assertTrue(ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
                else {
                    evidence("numbers")
                    assertTrue(clickAncestor(phone()))
                }
                val result = collect("contact.pick", job)
                assertEquals(result.toString(), if (cancel) "cancelled" else "completed", result.getString("status"))
                if (!cancel) {
                    val contact = result.getJSONObject("contact")
                    assertEquals(2, contact.length())
                    assertEquals("测试联系人", contact.getString("name"))
                    assertEquals("+12025550142", contact.getString("phoneNumber"))
                    assertFalse(result.toString().contains("0141"))
                }
                checkScope()
            } finally { native.call("release", job.toString()) }
        }
    }

    @Test fun singlePhotoDoesNotOpenTheLibrary() {
        libraryFixture()
        val provider = "com.android.providers.media.module"
        val fixtures = listOf("01", "02", "06").map { id ->
            context.assets.open("public/agent-avatars/office-avatar-$id.png").use { it.readBytes() }
        }
        assertFalse(KeecoDeviceAccess.visualMedia(context).any)
        for (cancel in listOf(true, false)) {
            val job = beginLibrary("media.pick")
            try {
                pollUntil("media") { nodes("$provider:id/icon_thumbnail").size >= 3 }
                if (cancel) assertTrue(ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
                else {
                    assertTrue(clickAncestor(nodes("$provider:id/icon_thumbnail").firstOrNull()))
                    pollUntil("submit") { nodes("$provider:id/button_add").isNotEmpty() }
                    evidence("selected")
                    assertTrue(click(nodes("$provider:id/button_add").firstOrNull()))
                }
                val result = collect("media.pick", job)
                assertEquals(result.toString(), if (cancel) "cancelled" else "completed", result.getString("status"))
                if (!cancel) {
                    assertFalse(result.has("files"))
                    assertEquals("image/png", result.getString("mediaType"))
                    val size = result.getInt("sizeBytes")
                    val bytes = java.io.ByteArrayOutputStream()
                    while (bytes.size() < size) {
                        val response = JSONObject(native.call("read", job.put("offset", bytes.size()).toString()))
                        val chunk = Base64.decode(response.getString("value"), Base64.NO_WRAP)
                        check(chunk.isNotEmpty())
                        bytes.write(chunk)
                    }
                    assertEquals(size, bytes.size())
                    assertTrue(fixtures.any { it.contentEquals(bytes.toByteArray()) })
                }
                assertFalse(KeecoDeviceAccess.visualMedia(context).any)
            } finally { native.call("release", job.toString()) }
        }
    }

    @Test fun photoCopyPublishesOnlyAfterConfirmationAndDoesNotReadTheLibrary() {
        libraryFixture()
        val bytes = context.assets.open("public/agent-avatars/office-avatar-08.png").use { it.readBytes() }
        val images = android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        fun own() = checkNotNull(resolver.query(images, arrayOf("_id"), "owner_package_name = ?",
            arrayOf(context.packageName), null)).use { c ->
            buildSet { while (c.moveToNext()) add(c.getLong(0)) }
        }
        val before = own()
        assertFalse(KeecoDeviceAccess.visualMedia(context).any)
        for (expected in listOf("failed", "cancelled", "completed")) {
            val job = beginLibrary("photo.save", JSONObject().put("attachmentId", UUID.randomUUID().toString()))
            try {
                for (offset in bytes.indices step 65536) {
                    val data = Base64.encodeToString(bytes, offset, minOf(65536, bytes.size-offset), Base64.NO_WRAP)
                    val chunk = JSONObject(job.toString()).put("offset", offset).put("data", data)
                    assertFalse(JSONObject(native.call("append", chunk.toString())).has("error"))
                }
                val present = JSONObject(job.toString()).put("name", "image.png")
                    .put("mediaType", if (expected == "failed") "image/jpeg" else "image/png")
                assertFalse(JSONObject(native.call("present", present.toString())).has("error"))
                if (expected != "failed") {
                    pollUntil("save") { nodes("android:id/button1").any { it.text == "保存副本" } }
                    if (expected == "completed") evidence("save")
                    assertTrue(click(nodes(if (expected == "cancelled") "android:id/button2" else "android:id/button1").first()))
                }
                val result = collect("photo.save", job)
                assertEquals(result.toString(), expected, result.getString("status"))
                assertFalse(KeecoDeviceAccess.visualMedia(context).any)
                if (expected == "failed") assertEquals("photo_save_failed", result.getString("code"))
                if (expected == "completed") {
                    val uri = ContentUris.withAppendedId(images, (own() - before).single())
                    try {
                        assertArrayEquals(bytes, checkNotNull(resolver.openInputStream(uri)).use { it.readBytes() })
                    } finally { resolver.delete(uri, null, null) }
                }
                assertEquals(before, own())
            } finally { native.call("release", job.toString()) }
        }
    }

    @Test fun minimumPermissionsStayWithinTheFirstPersonalRequest() {
        val mode = InstrumentationRegistry.getArguments().getString("minimum")
        assumeTrue(mode in setOf("allow", "deny"))
        val allow = mode == "allow"
        val names = setOf("calendar", "contacts", "location")
        fun envelope(name: String) = JSONObject().put("action", "access.minimum").put("personal", true)
            .put("accountScope", marker).put("input", JSONObject().put("permission", name))
        fun start(name: String): JSONObject {
            pollUntil("resumed before requesting $name") { activity.state == Lifecycle.State.RESUMED }
            val id = JSONObject(native.call("start", envelope(name).toString())).getInt("value")
            return JSONObject().put("id", id)
        }
        fun rows(): List<JSONObject> {
            val entries = runJob("access.read").getJSONObject("data").getJSONArray("access")
            return (0 until entries.length()).map(entries::getJSONObject)
        }
        assertTrue((0 until actions.length()).any { actions.getString(it) == "access.minimum" })
        assertEquals(names, rows().filter { it.optBoolean("canRequestMinimum") }.map { it.getString("permission") }.toSet())
        for (invalid in listOf(
            envelope("calendar").apply { remove("personal") }, envelope("location").put("personal", "true"),
            envelope("contacts").apply { remove("accountScope") }, envelope("contacts").put("accountScope", " "),
            envelope("location").put("approved", false), envelope("photos"), envelope("sms"),
            envelope("calendar").apply { getJSONObject("input").put("grant", "write") }
        )) assertTrue(JSONObject(native.call("start", invalid.toString())).has("error"))

        for (name in names) {
            val job = start(name)
            val released = !allow && name == "location"
            val button = "com.android.permissioncontroller:id/permission_" + when {
                !allow -> "deny_button"
                name == "location" -> "allow_foreground_only_button"
                else -> "allow_button"
            }
            pollUntil("system prompt for $name") { nodes(button).isNotEmpty() }
            evidence("minimum-$mode-$name")
            if (released) native.call("release", job.toString())
            assertTrue(click(nodes(button).first()))
            pollUntil("back after $name") { activity.state == Lifecycle.State.RESUMED && ui.rootInActiveWindow?.packageName == context.packageName }
            val row = rows().single { it.getString("permission") == name }
            val grants = KeecoDeviceAccess.runtime(name).map {
                context.checkSelfPermission(it) == android.content.pm.PackageManager.PERMISSION_GRANTED
            }
            assertEquals(listOf(allow, false), grants)
            assertFalse(row.has("canRequestMinimum"))
            instrumentation.sendStatus(0, android.os.Bundle().apply {
                putString("stream", "\n$name $row minimum=${grants.first()} expanded=${grants.last()} released=$released\n")
            })
            if (released) assertTrue(JSONObject(native.call("poll", job.toString())).has("error"))
            else {
                val result = collect("access.minimum", job)
                native.call("release", job.toString())
                if (allow) {
                    assertEquals("completed", result.getString("status"))
                    assertEquals("limited", row.getString("state"))
                    assertEquals(if (name == "location") "approximate" else "read", row.getString("limitedTo"))
                    assertTrue(row.getBoolean("canExpand"))
                    assertEquals(row.toString(), result.getJSONObject("data").toString())
                } else {
                    assertEquals("denied", row.getString("state"))
                    assertEquals("permission_denied", result.getString("code"))
                }
            }
            val repeat = start(name)
            try { assertEquals("permission_denied", collect("access.minimum", repeat).getString("code")) }
            finally { native.call("release", repeat.toString()) }
        }
        if (!allow) return
        val range = JSONObject().put("startMs", 1893488400000L).put("endMs", 1893492000000L)
        for (action in listOf("calendar.read", "calendars.read", "contacts.read")) {
            val input = if (action == "calendar.read") JSONObject(range.toString()) else JSONObject()
            val result = runJob(action, input.put("limit", 10))
            receipt(action, result)
            assertEquals("completed", result.getString("status"))
            assertTrue(result.has("records"))
        }
        assertTrue(KeecoDeviceData(context, "location.read", JSONObject().put("approximate", true)).granted)
        assertFalse(KeecoDeviceData(context, "wifi.read", JSONObject()).granted)
        assertTrue(KeecoDeviceAccess.requiresExpansion(context, KeecoDeviceAccess.runtime("location")))
        val create = KeecoEventCreation(context, range.put("title", marker)) { fail("write") }
        assertEquals("permission_denied", assertThrows(KeecoDeviceData.Refused::class.java) { create.prepare(true) }.code)
        for ((action, input) in listOf("event.create" to range, "contact.create" to JSONObject().put("name", marker))) {
            val blocked = runJob(action, input)
            if (action != "event.create") receipt(action, blocked)
            assertEquals("permission_denied", blocked.getString("code"))
        }
        val event = JSONObject().put("ref", "1|1893488400000")
        val contact = JSONObject().put("ref", marker)
        for (write in listOf(
            KeecoRecordChange(context, "event.delete", event),
            KeecoDeviceData(context, "contact.create", JSONObject().put("name", marker)),
            KeecoRecordChange(context, "event.update", event.put("title", marker)),
            KeecoRecordChange(context, "contact.update", contact.put("organization", marker)),
            KeecoRecordChange(context, "contact.delete", contact)
        )) {
            assertFalse(write.granted)
            assertThrows(IllegalStateException::class.java) { write.perform() }
        }
    }

    @Test fun expansionRequiresCurrentScopeAndTheOwnersTap() {
        val mode = InstrumentationRegistry.getArguments().getString("expand")
        assumeTrue(mode == "read" || mode == "write" || mode == "expired")
        fun envelope(name: String, from: String) = JSONObject().put("action", "access.expand").put("personal", true)
            .put("accountScope", marker).put("input", JSONObject().put("permission", name).put("from", from))
        fun start(name: String, from: String): JSONObject {
            pollUntil("foreground") { activity.state == Lifecycle.State.RESUMED }
            return JSONObject().put("id", JSONObject(native.call("start", envelope(name, from).toString())).getInt("value"))
        }
        fun settle(id: JSONObject) = try { collect("access.expand", id) } finally { native.call("release", id.toString()) }
        fun row(name: String): JSONObject {
            val rows = runJob("access.read").getJSONObject("data").getJSONArray("access")
            return (0 until rows.length()).map(rows::getJSONObject).single { it.getString("permission") == name }
        }
        assertTrue((0 until actions.length()).any { actions.getString(it) == "access.expand" })
        for (bad in listOf(
            envelope("location", "read"), envelope("photos", "read"), envelope("calendar", "approximate"),
            envelope("contacts", "read").apply { remove("personal") },
            envelope("contacts", "read").apply { remove("accountScope") },
            envelope("contacts", "read").put("approved", true),
            envelope("contacts", "read").apply { getJSONObject("input").put("extra", "x") }
        )) assertTrue(JSONObject(native.call("start", bad.toString())).has("error"))
        if (mode == "expired") {
            assertTrue(row("calendar").getBoolean("canExpand"))
            activity.onActivity {
                val id = JSONObject().put("id", JSONObject(native.call("start", envelope("calendar", "read").toString())).getInt("value"))
                native.call("release", id.toString())
                assertTrue(JSONObject(native.call("poll", id.toString())).has("error"))
            }
            assertEquals("read", row("calendar").getString("limitedTo"))
            val id = start("location", "approximate")
            pollUntil("location accuracy prompt") { ui.rootInActiveWindow?.packageName == "com.android.permissioncontroller" }
            native.call("release", id.toString())
            assertTrue(clickAncestor(ui.rootInActiveWindow.findAccessibilityNodeInfosByText("Keep approximate").firstOrNull()))
            pollUntil("back after release") { activity.state == Lifecycle.State.RESUMED }
            assertTrue(JSONObject(native.call("poll", id.toString())).has("error"))
            assertEquals("approximate", row("location").getString("limitedTo"))
            return
        }
        for (name in listOf("calendar", "contacts")) {
            val current = row(name)
            assertEquals(mode, current.getString("limitedTo"))
            assertTrue(current.getBoolean("canExpand"))
            if (mode == "write") {
                val action = if (name == "calendar") "calendars.read" else "contacts.read"
                val blocked = runJob(action, JSONObject().put("limit", 10))
                receipt(action, blocked)
                assertEquals("permission_denied", blocked.getString("code"))
            }
            assertEquals("permission_denied", settle(start(name, if (mode == "write") "read" else "write")).getString("code"))
            val result = settle(start(name, checkNotNull(mode)))
            assertEquals("completed", result.getString("status"))
            assertEquals("granted", result.getJSONObject("data").getString("state"))
            assertEquals(row(name).toString(), result.getJSONObject("data").toString())
            assertEquals("permission_denied", settle(start(name, mode)).getString("code"))
            instrumentation.sendStatus(0, android.os.Bundle().apply {
                putString("stream", "\n$name $mode -> ${result.getJSONObject("data")}\n")
            })
        }
        if (mode == "write") return
        val id = start("location", "approximate")
        pollUntil("location accuracy prompt") { ui.rootInActiveWindow?.packageName == "com.android.permissioncontroller" }
        evidence("decline-precise")
        val reject = ui.rootInActiveWindow.findAccessibilityNodeInfosByText("Keep approximate").firstOrNull()
            ?: nodes("com.android.permissioncontroller:id/permission_no_upgrade_button").firstOrNull()
        assertTrue(clickAncestor(reject))
        assertEquals("permission_denied", settle(id).getString("code"))
        assertEquals("approximate", row("location").getString("limitedTo"))
    }

    private fun selectionRequest() = JSONObject().put("action", "access.select")
        .put("personal", true).put("accountScope", marker)
        .put("input", JSONObject().put("permission", "photos"))

    private fun beginSelection(): JSONObject {
        val start = JSONObject(native.call("start", selectionRequest().toString()))
        return JSONObject().put("id", start.getInt("value"))
    }

    private fun photoPermission(): JSONObject {
        val access = runJob("access.read").getJSONObject("data").getJSONArray("access")
        val rows = (0 until access.length()).map(access::getJSONObject)
        assertFalse(rows.any { it.getString("permission") != "photos" && it.has("canSelect") })
        return rows.single { it.getString("permission") == "photos" }
    }

    @Test fun limitedLibraryReturnsOnlyTheSingleAuthorizedPhoto() {
        libraryFixture()
        assertFalse(KeecoDeviceAccess.visualMedia(context).any)
        assertTrue((0 until actions.length()).any { actions.getString(it) == "access.select" })
        assertFalse(photoPermission().has("canSelect"))
        for (invalid in listOf(
            selectionRequest().apply { remove("personal") },
            selectionRequest().apply { remove("accountScope") },
            selectionRequest().put("approved", true),
            selectionRequest().apply { getJSONObject("input").put("permission", "contacts") },
            selectionRequest().apply { getJSONObject("input").put("approved", true) }
        )) assertTrue(JSONObject(native.call("start", invalid.toString())).has("error"))
        val denied = beginSelection()
        try {
            assertEquals("permission_denied", collect("access.select", denied).getString("code"))
        } finally { native.call("release", denied.toString()) }
        for (deny in listOf(true, false)) {
            // The permission page sends previously denied users to Settings. Recreate a
            // separately initiated system selection here to exercise MediaStore filtering.
            val job = if (deny) beginLibrary("access.request", JSONObject().put("permission", "photos")) else {
                manageRuntime("photos")
                activity.onActivity { it.requestPermissions(KeecoDeviceAccess.runtime("photos"), 4392) }
                null
            }
            val permission = "com.android.permissioncontroller:id/" +
                if (deny) "permission_deny_button" else "permission_allow_selected_button"
            try {
                pollUntil("photo permission") { nodes(permission).isNotEmpty() }
                if (!deny) evidence("limited")
                assertTrue(click(nodes(permission).first()))
                if (!deny) {
                    val provider = "com.android.providers.media.module"
                    pollUntil("photos") { nodes("$provider:id/icon_thumbnail").size >= 3 }
                    assertTrue(clickAncestor(nodes("$provider:id/icon_thumbnail")[1]))
                    pollUntil("apply") { nodes("$provider:id/button_add").isNotEmpty() }
                    evidence("partial")
                    assertTrue(click(nodes("$provider:id/button_add").first()))
                }
                if (job != null) assertEquals("denied", collect("access.request", job).getJSONObject("data").getString("state"))
                else pollUntil("limited") { KeecoDeviceAccess.state(context, "photos") == "limited" }
            } finally { if (job != null) native.call("release", job.toString()) }
        }
        assertTrue(photoPermission().getBoolean("canSelect"))
        val read = runJob("photos.read", JSONObject().put("limit", 20))
        assertEquals(read.toString(), 1, read.getInt("totalCount"))
        val item = read.getJSONArray("records").getJSONObject(0)
        assertEquals("photo", item.getString("kind"))
        val query = JSONObject().put("ref", item.getString("ref"))
        val count = runJob("photos.read", JSONObject().put("countOnly", true))
        assertEquals(1, count.getInt("totalCount"))
        assertEquals(0, count.getJSONArray("records").length())
        val albums = runJob("albums.read", JSONObject().put("limit", 10)).getJSONArray("records")
        assertEquals(1, albums.length())
        assertEquals("KeeCoLab", albums.getJSONObject(0).getString("title"))
        assertEquals(1, albums.getJSONObject(0).getInt("count"))
        for (cancel in listOf(true, false)) {
            val job = beginLibrary("photo.fetch", query)
            try {
                pollUntil("fetch") { nodes("android:id/button1").isNotEmpty() }
                if (!cancel) evidence("fetch")
                assertTrue(click(nodes(if (cancel) "android:id/button2" else "android:id/button1").first()))
                val result = collect("photo.fetch", job)
                assertEquals(result.toString(), if (cancel) "cancelled" else "completed", result.getString("status"))
                if (!cancel) {
                    assertEquals("image/jpeg", result.getString("mediaType"))
                    val response = JSONObject(native.call("read", job.put("offset", 0).toString()))
                    val head = Base64.decode(response.getString("value"), Base64.NO_WRAP)
                    assertTrue(head.size > 3 && head[0] == 0xff.toByte() && head[1] == 0xd8.toByte())
                }
            } finally { native.call("release", job.toString()) }
        }
        assertEquals("limited", KeecoDeviceAccess.state(context, "photos"))
        val fabricated = JSONObject().put("ref", "content://media/external/images/media/1")
        assertEquals("failed", runJob("photo.fetch", fabricated).getString("status"))
    }

    @Test fun selectionChangeInvalidatesReviewedContent() {
        libraryFixture()
        assumeTrue(KeecoDeviceAccess.state(context, "photos") == "limited")
        val all = JSONObject().put("limit", 20)
        val listed = runJob("photos.read", all)
        assertEquals(1, listed.getInt("totalCount"))
        val ref = listed.getJSONArray("records").getJSONObject(0).getString("ref")
        val request = JSONObject().put("ref", ref)
        val previous = KeecoDeviceData(context, "photo.fetch", request)
        checkNotNull(previous.preview()).recycle()
        assertTrue(photoPermission().getBoolean("canSelect"))
        val pending = beginLibrary("photos.read", all)
        assertEquals(1, collect("photos.read", pending).getInt("totalCount"))
        val selection = beginSelection()
        try {
            val provider = "com.android.providers.media.module"
            fun items() = nodes("$provider:id/icon_thumbnail")
            pollUntil("reselect") {
                click(nodes("com.android.permissioncontroller:id/permission_allow_selected_button").firstOrNull())
                items().size == 3
            }
            assertEquals("pending", JSONObject(native.call("poll", selection.toString())).getJSONObject("value").getString("status"))
            val duplicate = beginSelection()
            try {
                assertTrue(collect("access.select", duplicate).getString("code") in setOf("foreground_required", "device_busy"))
            } finally { native.call("release", duplicate.toString()) }
            SystemClock.sleep(500)
            assertTrue(clickAncestor(items()[1]))
            SystemClock.sleep(300)
            assertTrue(clickAncestor(items()[0]))
            SystemClock.sleep(350)
            evidence("reselected")
            assertTrue(click(nodes("$provider:id/button_add").first()))
            val result = collect("access.select", selection)
            assertEquals("opened", result.getString("status"))
            assertEquals(1, result.length())
            pollUntil("updated") { activity.state == Lifecycle.State.RESUMED && KeecoDeviceAccess.state(context, "photos") == "limited" }
            assertEquals("permission_denied", collect("photos.read", pending).getString("code"))
        } finally {
            native.call("release", selection.toString())
            native.call("release", pending.toString())
        }
        val updated = runJob("photos.read", all)
        assertEquals(updated.toString(), 1, updated.getInt("totalCount"))
        assertNotEquals(ref, updated.getJSONArray("records").getJSONObject(0).getString("ref"))
        assertTrue(runCatching { previous.handover() }.exceptionOrNull() is KeecoDeviceData.Refused)
        assertEquals("failed", runJob("photo.fetch", request).getString("status"))
    }

    @Test fun changedImagesAndVideoNeverReplaceTheReviewedAttachment() {
        libraryFixture()
        assumeTrue(KeecoDeviceAccess.state(context, "photos") == "limited")
        val file = java.io.File(context.cacheDir, "test-player.mp4")
        assumeTrue(file.isFile)
        fun image(id: String) = context.assets.open("public/agent-avatars/office-avatar-$id.png").use { it.readBytes() }
        for (video in listOf(false, true)) {
            val payload = if (video) file.readBytes() else image("04")
            val replacement = if (video) payload.clone().apply { this[lastIndex]++ } else image("05")
            val type = if (video) "video/mp4" else "image/png"
            val collection = if (video) android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                else android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            val uri = checkNotNull(resolver.insert(collection, ContentValues().apply {
                put("_display_name", marker + if (video) ".mp4" else ".png")
                put("mime_type", type)
                put("relative_path", (if (video) "Movies/" else "Pictures/") + marker)
                put("is_pending", 1)
            }))
            try {
                checkNotNull(resolver.openOutputStream(uri, "w")).use { it.write(payload) }
                resolver.update(uri, ContentValues().apply { put("is_pending", 0) }, null, null)
                val albums = runJob("albums.read", JSONObject().put("limit", 30)).getJSONArray("records")
                val album = (0 until albums.length()).map { albums.getJSONObject(it) }.single { it.getString("title") == marker }
                val listed = KeecoDeviceData(context, "photos.read", JSONObject().put("album", album.getString("ref")).put("limit", 2)).perform()
                val ref = listed.getJSONArray("records").getJSONObject(0).getString("ref")
                val input = JSONObject().put("ref", ref)
                val reviewed = KeecoDeviceData(context, "photo.fetch", input)
                assertTrue(runCatching { reviewed.handover() }.isFailure)
                checkNotNull(reviewed.preview()).recycle()
                if (video) {
                    val job = beginLibrary("photo.fetch", input)
                    try {
                        pollUntil("video") { nodes("android:id/button1").any { it.text == "取用视频" } }
                        evidence("video")
                        assertTrue(click(nodes("android:id/button1").first()))
                        val result = collect("photo.fetch", job)
                        assertEquals(result.toString(), type, result.getString("mediaType"))
                        val read = JSONObject(native.call("read", job.put("offset", 0).toString()))
                        val bytes = Base64.decode(read.getString("value"), Base64.NO_WRAP)
                        assertArrayEquals(payload.copyOf(bytes.size), bytes)
                    } finally { native.call("release", job.toString()) }
                }
                checkNotNull(resolver.openOutputStream(uri, "wt")).use { it.write(replacement) }
                val rejection = runCatching { reviewed.handover() }.exceptionOrNull()
                assertTrue(rejection.toString(), rejection is KeecoDeviceData.Refused)
            } finally { resolver.delete(uri, null, null) }
        }
    }

    @Test fun noPhonePickerDoesNotFallBackToFullLibraryAccess() {
        libraryFixture()
        assumeTrue(KeecoEditors.resolve(context, KeecoContacts.picker()) == null)
        assertFalse(actions.toString().contains("contact.pick"))
        assertTrue(actions.toString().contains("contacts.read"))
        val result = runJob("contact.pick")
        assertEquals("handler_unavailable", result.getString("code"))
        receipt("contact.pick", result)
    }

    @Test fun mergedContactCannotBeDeletedAsOneRawPerson() {
        libraryFixture()
        requireRuntime("contacts")
        val contacts = android.provider.ContactsContract.Contacts.CONTENT_URI
        val raw = android.provider.ContactsContract.RawContacts.CONTENT_URI
        val ids = mutableListOf<Long>()
        fun rawId(name: String): Long {
            val person = runJob("contact.create", JSONObject().put("name", name).put("organization", ""))
            assertEquals(person.toString(), "completed", person.getString("status"))
            val id = checkNotNull(resolver.query(contacts, arrayOf("_id"), "lookup = ?", arrayOf(person.getString("ref")), null))
                .use { check(it.count == 1 && it.moveToFirst()); it.getLong(0) }
            return checkNotNull(resolver.query(raw, arrayOf("_id"), "contact_id = ?", arrayOf(id.toString()), null))
                .use { check(it.count == 1 && it.moveToFirst()); it.getLong(0) }
        }
        try {
            ids += rawId("$marker-first")
            ids += rawId("$marker-second")
            val values = ContentValues().apply {
                put("type", android.provider.ContactsContract.AggregationExceptions.TYPE_KEEP_TOGETHER)
                put("raw_contact_id1", ids[0])
                put("raw_contact_id2", ids[1])
            }
            resolver.update(android.provider.ContactsContract.AggregationExceptions.CONTENT_URI, values, null, null)
            fun count() = checkNotNull(resolver.query(raw, arrayOf("contact_id"), "_id IN (?,?) AND deleted=0",
                ids.map { it.toString() }.toTypedArray(), null)).use { rows ->
                buildList { while (rows.moveToNext()) add(rows.getLong(0)) }
            }
            pollUntil("aggregate") { count().let { it.size == 2 && it.first() == it.last() } }
            val records = runJob("contacts.read", JSONObject().put("name", marker).put("limit", 5)).getJSONArray("records")
            assertEquals(1, records.length())
            val target = JSONObject().put("ref", records.getJSONObject(0).getString("ref"))
            val result = runJob("contact.delete", target)
            assertEquals("failed", result.getString("status"))
            assertEquals(2, count().size)
            receipt("contact.delete merged", result)
        } finally {
            for (id in ids) resolver.delete(ContentUris.withAppendedId(raw, id), null, null)
        }
    }

    @Test fun clearingSignalsDropsQueuedNotificationsAndPriorPulls() {
        libraryFixture()
        assumeTrue(InstrumentationRegistry.getArguments().getString("signalFixture") == "1")
        val listener = android.content.ComponentName(context, KeecoNotificationListener::class.java)
        val service = context.getSystemService(android.app.NotificationManager::class.java)
        assumeTrue(!service.isNotificationListenerAccessGranted(listener))
        fun access(allow: Boolean) {
            val operation = if (allow) "allow_listener" else "disallow_listener"
            android.os.ParcelFileDescriptor.AutoCloseInputStream(
                ui.executeShellCommand("cmd notification $operation ${listener.flattenToString()}")
            ).use { it.readBytes() }
            pollUntil("access change") { service.isNotificationListenerAccessGranted(listener) == allow }
        }
        // Android stops posting after 50 concurrent notifications for a package. Repeated
        // runs use the same synthetic shell sender on this disposable image.
        fun removeFixtures() {
            if (!service.isNotificationListenerAccessGranted(listener)) return
            val connected = KeecoNotificationListener.connect(context)
            connected.activeNotifications.filter {
                it.packageName == "com.android.shell" && it.tag?.matches(Regex("lab-KeeCo-[a-f0-9]{7}-[a-z-]+")) == true
            }.forEach { connected.cancelNotification(it.key) }
        }
        try {
            access(true)
            pollUntil("connected") { runCatching { KeecoNotificationListener.connect(context) }.isSuccess }
            removeFixtures()
            testSignalQueue(::access)
        } finally {
            native.call("signals.clear", "{}")
            try { removeFixtures() } finally { access(false) }
            activity.moveToState(Lifecycle.State.RESUMED)
        }
    }

    @Test fun alreadyGrantedRuntimeAccessOpensSystemSettings() {
        libraryFixture()
        requireRuntime("calendar")
        manageRuntime("calendar")
        assertEquals("granted", KeecoDeviceAccess.state(context, "calendar"))
    }

    @Test fun emptyCalendarScopeNeverRequestsReadAccess() {
        libraryFixture()
        val permission = android.Manifest.permission.READ_CALENDAR
        fun denied() = assertEquals(android.content.pm.PackageManager.PERMISSION_DENIED, context.checkSelfPermission(permission))
        denied()
        val interval = JSONObject().put("startMs", 1234000).put("endMs", 1235000).put("calendars", JSONArray())
        val list = runJob("calendar.list", interval, approved = false)
        assertEquals("completed", list.getString("status"))
        assertFalse(list.getBoolean("truncated"))
        assertEquals(0, list.getJSONArray("events").length())
        denied()
        val read = runJob("calendar.read", interval.put("limit", 10), approved = false)
        assertEquals("completed", read.getString("status"))
        assertEquals(0, read.getJSONArray("records").length())
        denied()
        for (action in listOf("calendar.list", "calendar.read")) {
            val malformed = runJob(action, interval.put("calendars", JSONObject.NULL), approved = false)
            assertEquals("failed", malformed.getString("status"))
            denied()
        }
    }

    private fun testSignalQueue(access: (Boolean) -> Unit) {
        pollUntil("host startup") { TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY }
        // Run the native collector with no visible activity. An unrelated foreground host may
        // clear its own subscriptions when the synthetic account first comes online.
        activity.moveToState(Lifecycle.State.CREATED)
        SystemClock.sleep(1500)
        val store = context.getSharedPreferences("keeco-device-signals", android.content.Context.MODE_PRIVATE)
        val source = "com.android.shell"
        val request = JSONObject().put("notifications", JSONObject().put("apps", JSONArray().put(source)))
        val expiry = System.currentTimeMillis() + 180_000
        fun describe() = JSONObject(native.call("describe", "{}")).getJSONObject("value")
        fun grant() = describe().getJSONObject("signalGrants").optString("notifications")
        assertTrue(describe().getBoolean("signalsClear"))
        assertTrue(describe().getBoolean("signalsSession"))
        val firstGrant = grant()
        assertTrue(firstGrant.isNotBlank())
        fun clear() {
            val result = JSONObject(native.call("signals.clear", "{}"))
            assertTrue(result.has("value") && result.isNull("value"))
            assertFalse(store.contains("apps"))
        }
        fun envelope(owner: String = marker, until: Long = expiry, input: JSONObject = request) = JSONObject()
            .put("action", "signals.pull").put("accountScope", owner).put("expiresAt", until).put("input", input)
        fun start(args: JSONObject) = JSONObject().put("id", JSONObject(native.call("start", args.toString())).getInt("value"))
        fun receive(job: JSONObject) = collect("signals.pull", job).getJSONObject("data").getJSONArray("notifications")
        fun pull(args: JSONObject = envelope()): JSONArray {
            val job = start(args)
            return try { receive(job) } finally { native.call("release", job.toString()) }
        }
        fun publish(tag: String) {
            val name = "lab-$marker-$tag"
            android.os.ParcelFileDescriptor.AutoCloseInputStream(
                ui.executeShellCommand("cmd notification post -t KeeCoLab $name synthetic")
            ).use { it.readBytes() }
            pollUntil("shell notification") {
                KeecoNotificationListener.connect(context).activeNotifications.any { it.packageName == source && it.tag == name }
            }
            SystemClock.sleep(250)
        }
        fun refused(args: JSONObject) = assertEquals("invalid_request", JSONObject(native.call("start", args.toString())).getString("error"))
        refused(envelope().apply { remove("accountScope") })
        refused(envelope().apply { remove("expiresAt") })
        refused(envelope().put("expiresAt", expiry.toString()))
        refused(envelope(until = System.currentTimeMillis() - 1))
        refused(envelope(input = JSONObject(request.toString()).put("accountScope", marker)))
        store.edit().putStringSet("apps", setOf(source)).apply()
        publish("legacy")
        assertEquals(0, pull().length())
        clear()
        assertEquals(firstGrant, grant())
        assertEquals(0, pull().length())
        assertFalse(store.contains("apps"))
        publish("live")
        val delivered = start(envelope())
        assertEquals(1, receive(delivered).length())
        publish("queued")
        access(false)
        pollUntil("revoked") { grant().isEmpty() }
        assertEquals(0, receive(delivered).length())
        access(true)
        pollUntil("reconnected") { grant().isNotEmpty() }
        assertNotEquals(firstGrant, grant())
        assertEquals(0, receive(delivered).length())
        native.call("release", delivered.toString())
        publish("before-reactivation")
        assertEquals(0, pull().length())
        publish("reconnected")
        assertTrue(pull().toString().contains("lab-$marker-reconnected"))
        publish("other-owner")
        assertEquals(0, pull(envelope(owner = "other")).length())
        publish("other-scope")
        assertEquals(0, pull(envelope(owner = "other", input = JSONObject())).length())
        assertEquals(0, pull(envelope(owner = "other")).length())
        val until = System.currentTimeMillis() + 1700
        assertEquals(0, pull(envelope(until = until)).length())
        publish("about-to-expire")
        val expiring = start(envelope(until = until))
        assertEquals(1, receive(expiring).length())
        SystemClock.sleep((until - System.currentTimeMillis() + 100).coerceAtLeast(0))
        assertEquals("failed", collect("expired", expiring).getString("status"))
        native.call("release", expiring.toString())
        publish("after-expiry")
        assertEquals(0, pull().length())
        publish("before-clear")
        val prior = start(envelope())
        assertEquals(1, receive(prior).length())
        val currentGrant = grant()
        clear()
        clear()
        assertEquals(currentGrant, grant())
        val stale = collect("cleared", prior)
        assertEquals("failed", stale.getString("status"))
        assertFalse(stale.has("data"))
        native.call("release", prior.toString())
        val ticket = KeecoNotificationListener.begin(context, Any(), envelope())
        assertTrue(JSONObject(native.call("signals.clear", """{"apps":[]}""")).has("error"))
        assertTrue(KeecoNotificationListener.current(ticket))
        clear()
        assertTrue(runCatching { KeecoDeviceSignals.pull(context, request, ticket) }.isFailure)
        assertTrue(runCatching { KeecoNotificationListener.pull(context, ticket) }.isFailure)
        publish("off")
        assertEquals(0, pull().length())
        publish("resumed")
        val result = pull()
        assertEquals(1, result.length())
        assertTrue(result.toString().contains("lab-$marker-resumed"))
        assertFalse(store.contains("apps"))
        clear()
    }

    @Test fun systemContactsKeepLabelsAndRejectDuplicateOrStaleWrites() {
        requireRuntime("contacts")
        val contact = JSONObject().put("name", marker).put("phoneNumbers", JSONArray().put("+12025550123")).put("organization", "Old")
        val ref = runJob("contact.create", contact).getString("ref")
        try {
            val phone = "+1" + "2".repeat(31)
            val delta = JSONObject().put("ref", ref).put("organization", "New").put("addPhoneNumber", phone).put("addEmailAddress", "fixture@example.com")
            assertTrue(KeecoRecordChange(context, "contact.update", delta).scope.isNotBlank())
            val updated = trusted("contact.update", delta, marker)
            assertEquals(updated.toString(), "completed", updated.getString("status"))
            assertEquals(ref, updated.getString("ref"))
            val contacts = runJob("contacts.read", JSONObject().put("limit", 10).put("name", marker))
            for (value in listOf("New", phone, "+12025550123", "fixture@example.com")) assertTrue(contacts.toString().contains(value))
            val byPhone = runJob("contacts.read", JSONObject().put("limit", 10).put("phoneNumber", "+12025550123"))
            assertEquals(ref, byPhone.getJSONArray("records").getJSONObject(0).getString("ref"))
            assertEquals("failed", runJob("contact.update", delta).getString("status"))
            val second = JSONObject().put("ref", ref).put("organization", "Newer")
            val result = runJob("contact.update", second, confirm = marker) {
                val parallel = KeecoRecordChange(context, "contact.update", JSONObject().put("ref", ref).put("organization", "Conflict"))
                check(parallel.scope.isNotBlank())
                parallel.perform()
            }
            assertEquals("target_changed", result.getString("code"))
            val delete = JSONObject().put("ref", ref)
            assertEquals("cancelled", runJob("contact.delete", delete, confirm = marker, cancel = true).getString("status"))
            val changed = runJob("contact.delete", delete, confirm = marker) {
                val parallel = KeecoRecordChange(context, "contact.update", JSONObject().put("ref", ref).put("organization", "Updated"))
                check(parallel.scope.isNotBlank())
                parallel.perform()
            }
            assertEquals("target_changed", changed.getString("code"))
        } finally {
            val delete = JSONObject().put("ref", ref)
            assertEquals("completed", runJob("contact.delete", delete, confirm = marker) { evidence("delete") }.getString("status"))
            assertEquals("failed", runJob("contact.delete", delete).getString("status"))
        }
    }
}
