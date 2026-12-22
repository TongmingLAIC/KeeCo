package ac.cn.tlaic.keeco

import android.app.NotificationManager
import android.content.ComponentName
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

class KeecoPanelInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val args = InstrumentationRegistry.getArguments()
    private val app = instrumentation.targetContext
    private val native = KeecoDeviceFacilities(app)
    private val ui get() = instrumentation.uiAutomation
    private val root get() = ui.rootInActiveWindow

    private fun isolated(work: (ActivityScenario<MainActivity>) -> Unit) {
        assumeTrue(args.getString("isolatedPanels") == "1" && app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT == 36 &&
            app.getSystemService(ConnectivityManager::class.java).activeNetwork == null)
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                until("foreground") { it.state == Lifecycle.State.RESUMED }
                work(it)
            } finally { native.call("close", "{}") }
        }
    }

    private fun until(label: String, ready: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 14000
        while (!ready()) {
            check(SystemClock.elapsedRealtime() < deadline) { "timeout: $label" }
            SystemClock.sleep(55)
        }
    }

    private fun snap(name: String) {
        if (args.getString("panelPreview") != "1") return
        SystemClock.sleep(470)
        val bitmap = checkNotNull(ui.takeScreenshot())
        app.openFileOutput("$name.png", 0).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }

    private fun click(node: AccessibilityNodeInfo?) = node?.let { selected ->
        generateSequence(selected) { it.parent }.firstOrNull { it.isClickable && it.isEnabled }
            ?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    } == true

    private fun start(action: String, input: JSONObject = JSONObject()): String {
        val envelope = JSONObject().put("action", action).put("input", input)
        val result = JSONObject(native.call("start", envelope.toString()))
        assertFalse(result.toString(), result.has("error"))
        return JSONObject().put("id", result.getInt("value")).toString()
    }

    private fun log(line: String) {
        instrumentation.sendStatus(0, Bundle().apply { putString("stream", "\n$line\n") })
    }

    private fun receipt(id: String, label: String): JSONObject {
        var result = JSONObject()
        until(label) {
            result = JSONObject(native.call("poll", id)).getJSONObject("value")
            result.getString("status") != "pending"
        }
        native.call("release", id)
        instrumentation.waitForIdleSync()
        log("$label $result")
        return result
    }

    @Test fun chooserReportsOnlyExplicitTargetAndNoIdentity() = isolated { activity ->
        val info = app.packageManager.getReceiverInfo(ComponentName(app, KeecoShareSelection::class.java), 0)
        assertFalse(info.exported)
        for (mode in listOf("back", "release", "text", "file")) {
            until("app foreground") { activity.state == Lifecycle.State.RESUMED && root?.packageName == app.packageName }
            val id = if (mode == "file") {
                val request = start("file.share", JSONObject().put("attachmentId", "01dead00-2222-7444-a888-000000000001"))
                val payload = Base64.encodeToString("A synthetic test".toByteArray(), Base64.NO_WRAP)
                native.call("append", JSONObject(request).put("offset", 0).put("data", payload).toString())
                native.call("present", JSONObject(request).put("name", "Local.txt").put("mediaType", "text/plain").toString())
                request
            } else start("share.text", JSONObject().put("text", "Synthetic test"))
            until("chooser") { root?.findAccessibilityNodeInfosByText("Local fixture")?.isNotEmpty() == true }
            if (mode == "release") {
                assertEquals("opened", JSONObject(native.call("release", id)).getString("value"))
                instrumentation.waitForIdleSync()
                assertTrue(KeecoShareSelection.waiting.isEmpty())
                instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
                continue
            }
            if (mode == "back") instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            else {
                if (mode == "text") snap("system-chooser")
                until("inert local target") { click(root?.findAccessibilityNodeInfosByText("Local fixture")?.firstOrNull()) }
            }
            val report = receipt(id, mode)
            if (mode == "back") {
                assertEquals("opened", report.getString("status"))
                assertFalse(report.has("data"))
            } else {
                assertEquals("completed", report.getString("status"))
                assertEquals(1, report.getJSONObject("data").length())
                assertEquals("selected", report.getJSONObject("data").getString("outcome"))
            }
            assertTrue(KeecoShareSelection.waiting.isEmpty())
        }
    }

    @Test fun panelReportsOnlyRequestedValueAndDndHonorsCurrentAuthorization() = isolated {
        for (key in listOf("display.dark-mode", "display.screen-timeout")) {
            val id = start("settings.open", JSONObject().put("key", key))
            until("system settings") { root?.packageName == "com.android.settings" }
            if (key == "display.dark-mode") snap("system-settings")
            instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            val returned = receipt(id, key)
            val timeout = android.provider.Settings.System.getInt(app.contentResolver,
                android.provider.Settings.System.SCREEN_OFF_TIMEOUT, -1) / 1000
            if (key == "display.screen-timeout" && timeout !in 15..3600) {
                assertEquals("opened", returned.getString("status"))
                assertFalse(returned.has("data"))
            } else {
                val result = returned.getJSONObject("data")
                assertEquals(key, result.getString("key"))
                assertEquals(result.get("previous"), result.get("current"))
                assertEquals(3, result.length())
            }
        }
        val params = JSONObject().put("keys", org.json.JSONArray().put("focus.do-not-disturb"))
        val state = receipt(start("settings.read", params), "DND").getJSONObject("data").getJSONArray("settings")
        assertEquals(1, state.length())
        val item = state.getJSONObject(0)
        val manager = app.getSystemService(NotificationManager::class.java)
        assertEquals(KeecoDeviceSettings.interruption(manager.currentInterruptionFilter).first, item.getString("filter"))
        assertEquals(manager.isNotificationPolicyAccessGranted, item.has("ownRule"))
    }

    @Test fun noteHandOffReachesTypedAndUntypedEditorsOnly() = isolated { activity ->
        fun configure(target: String) {
            val component = "ac.cn.tlaic.keeco.acceptance.test/ac.cn.tlaic.keeco.NoteFixtureEditor\$Configure"
            android.os.ParcelFileDescriptor.AutoCloseInputStream(
                ui.executeShellCommand("am broadcast -n $component --es target $target")
            ).bufferedReader().use { it.readText() }
            until("test editor") {
                val draft = KeecoIntents.note(app.packageManager, "title", "body")
                if (target == "none") draft == null else
                    draft?.resolveActivity(app.packageManager)?.className == "ac.cn.tlaic.keeco.test.$target"
            }
        }
        val note = JSONObject().put("title", "周五会议准备").put("body", "带上白板笔和材料清单。")
        try {
            configure("none")
            assertFalse("note.create" in KeecoSystemTask.available(app))
            for (target in listOf("NotePlain", "NoteUntyped", "NoteSystem", "NoteSystemPlain")) {
                configure(target)
                assertTrue("note.create" in KeecoSystemTask.available(app))
                val id = start("note.create", note)
                until("original review") { root?.packageName == app.packageName &&
                    click(root?.findAccessibilityNodeInfosByText("打开笔记")?.firstOrNull()) }
                assertEquals("opened", receipt(id, target).getString("status"))
                until("matching draft") {
                    root?.packageName == "ac.cn.tlaic.keeco.acceptance.test" &&
                        root?.findAccessibilityNodeInfosByText("标题与正文核对通过")?.isNotEmpty() == true
                }
                snap("fixture-$target")
                instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
                until("returned to app") { activity.state == Lifecycle.State.RESUMED && root?.packageName == app.packageName }
            }
        } finally { configure("none") }
        assertFalse("note.create" in KeecoSystemTask.available(app))
    }

    @Test fun dndSettingOnlyAfterManualSystemAccess() = isolated {
        assumeTrue(args.getString("manualDndAccess") == "1")
        val manager = app.getSystemService(NotificationManager::class.java)
        check(manager.isNotificationPolicyAccessGranted)
        check(manager.currentInterruptionFilter == NotificationManager.INTERRUPTION_FILTER_ALL)
        fun apply(enabled: Boolean): JSONObject {
            val input = JSONObject().put("key", "focus.do-not-disturb").put("value", enabled)
            val id = start("settings.set", input)
            until("DND review") { root?.packageName == app.packageName &&
                click(root?.findAccessibilityNodeInfosByText("应用修改")?.firstOrNull()) }
            val report = receipt(id, "DND $enabled").getJSONObject("data")
            assertEquals(enabled, report.getBoolean("current"))
            return report
        }
        val active = try { apply(true) } finally { apply(false) }
        assertTrue(active.has("ownRule"))
        assertEquals("priority", active.getString("filter"))
        assertEquals(NotificationManager.INTERRUPTION_FILTER_ALL, manager.currentInterruptionFilter)
    }

    @Test fun newTileAndAlreadyPresentAreDistinct() = isolated {
        assumeTrue(args.getString("isolatedTile") == "1")
        for (outcome in listOf("added", "exists")) {
            val id = start("tile.add", JSONObject().put("destination", "file"))
            until("review") { root?.packageName == app.packageName &&
                click(root?.findAccessibilityNodeInfosByText("请求添加")?.firstOrNull()) }
            if (outcome == "added") {
                until("system tile confirmation") { root?.packageName == "com.android.systemui" }
                snap("system-tile")
                until("add test tile") { root?.packageName == "com.android.systemui" &&
                    click(root?.findAccessibilityNodeInfosByText("Add")?.firstOrNull {
                        it.text?.toString()?.lowercase() in setOf("add", "add tile")
                    }) }
            }
            val report = receipt(id, "tile.add")
            assertEquals(outcome, report.getJSONObject("data").getString("outcome"))
        }
    }

    @Test fun handsetPickerOnlyAndSeparateBatteryReadings() = isolated { activity ->
        val entries = arrayOf(Any(), Any(), Any())
        val readings = KeecoBatteryReadings(entries.toList())
        assertFalse(readings.accept(entries[2], 99))
        assertTrue(readings.accept(entries[0], 51))
        assertTrue(runCatching { readings.result("Fixture") }.isFailure)
        assertTrue(readings.accept(entries[1], 82))
        assertTrue(readings.accept(entries[2], 0))
        val result = readings.result("Fixture")
        assertFalse(result.has("level"))
        assertEquals("[51,82,0]", result.getJSONArray("levels").toString())
        val one = KeecoBatteryReadings(entries.take(1))
        assertTrue(one.accept(entries[0], 19))
        assertEquals(19, one.result("Fixture").getInt("level"))
        log("Synthetic battery sequence $result")
        val request = JSONObject().put("action", "usb.pick").put("input", JSONObject()).put("accountScope", "test")
        for (bad in listOf(request, JSONObject(request.toString()).put("personal", true).put("approved", true),
            JSONObject(request.toString()).put("personal", true).put("input", JSONObject().put("device", 0)))) {
            assertTrue(JSONObject(native.call("start", bad.toString())).has("error"))
        }
        val choices = listOf(KeecoUsb.Device("pathA", 8, 100, 10, 1), KeecoUsb.Device("pathB", 9, 200, 20, 2))
        for (mode in listOf("cancel", "changed", "choose")) {
            var report: JSONObject? = null
            var reads = 0
            activity.onActivity { host ->
                val task = KeecoSystemTask(host, "usb.pick", JSONObject(), "test", null, null, null, null,
                    { true }, { error("no bytes") }, { _, _ -> error("no handoff") }, { _, _ -> error("no permission") },
                    { report = it }, { error("no attachments") })
                task.foreground()
                KeecoUsb.choose(task, choices) { item ->
                    assertEquals(choices[1], item)
                    if (mode == "changed") null else item.result(34) { reads++; Triple(3, 1, it) }
                }
            }
            until("USB prompt") { root?.findAccessibilityNodeInfosByText("查看接口")?.isNotEmpty() == true }
            val confirm = "android:id/button1"
            assertFalse(root!!.findAccessibilityNodeInfosByViewId(confirm).single().isEnabled)
            if (mode != "cancel") {
                until("second fixture") { click(root?.findAccessibilityNodeInfosByText("厂商 200")?.firstOrNull()) }
                if (mode == "choose") snap("usb-fixture")
            }
            val button = if (mode == "cancel") "android:id/button2" else confirm
            until("confirm") { click(root?.findAccessibilityNodeInfosByViewId(button)?.firstOrNull()) }
            until("USB report") { instrumentation.waitForIdleSync(); report != null }
            val settled = checkNotNull(report)
            if (mode == "choose") {
                assertEquals(32, reads)
                val row = settled.getJSONObject("data").getJSONObject("device")
                assertEquals(32, row.getJSONArray("interfaces").length())
                assertTrue(row.getBoolean("interfacesTruncated"))
                assertEquals(200, row.getInt("vendorId"))
                assertEquals(5, row.length())
                assertFalse(settled.toString().contains("path"))
                log("Synthetic USB selection: one device, $reads descriptors, truncated, no handle")
            } else {
                assertEquals(0, reads)
                if (mode == "changed") assertEquals("target_changed", settled.getString("code"))
                else assertEquals("cancelled", settled.getString("status"))
            }
        }
    }
}
