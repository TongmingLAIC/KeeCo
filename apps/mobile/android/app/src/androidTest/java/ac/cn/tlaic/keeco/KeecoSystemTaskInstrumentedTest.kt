package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.nfc.NdefRecord
import android.os.SystemClock
import android.provider.AlarmClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class KeecoSystemTaskInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext

    @Test fun intentsOnlyCarryTheRequestedFields() {
        val query = "东门 & 南门?q=1#2"
        assertEquals("geo:0,0?q=" + android.net.Uri.encode(query), KeecoIntents.map(query).dataString)
        val draft = KeecoIntents.compose("demo+test@example.com", "测试 & 分享", "abc&bcc=fake")
        assertEquals(Intent.ACTION_SENDTO, draft.action)
        assertEquals("mailto", draft.scheme)
        assertFalse(draft.dataString!!.contains("&bcc="))
        assertEquals("abc&bcc=fake", draft.getStringExtra(Intent.EXTRA_TEXT))
        assertTrue(runCatching { KeecoIntents.compose("user@example.com", "\nbcc:bad", "") }.isFailure)
        assertEquals("正文", KeecoIntents.note("标题", "正文").getStringExtra(Intent.EXTRA_TEXT))
        val alarm = KeecoIntents.alarm(8, 20, "测试")
        assertEquals(AlarmClock.ACTION_SET_ALARM, alarm.action)
        assertEquals(8, alarm.getIntExtra(AlarmClock.EXTRA_HOUR, -1))
        assertEquals(20, alarm.getIntExtra(AlarmClock.EXTRA_MINUTES, -1))
        assertFalse(alarm.getBooleanExtra(AlarmClock.EXTRA_SKIP_UI, true))
        val timer = KeecoIntents.timer(90, "计时")
        assertEquals(AlarmClock.ACTION_SET_TIMER, timer.action)
        assertEquals(90, timer.getIntExtra(AlarmClock.EXTRA_LENGTH, -1))
        assertFalse(timer.getBooleanExtra(AlarmClock.EXTRA_SKIP_UI, true))
        assertEquals(context.packageName, KeecoDestination.HOME.intent(context).component!!.packageName)
    }

    @Test fun boundedCapturesAndUntrustedTags() {
        assertEquals("文本", KeecoSystemData.decode(NdefRecord.createTextRecord("zh", "文本"))!!.getString("text"))
        assertNull(KeecoSystemData.decode(NdefRecord.createUri("tel:10086")))
        assertNull(KeecoSystemData.decode(NdefRecord.createTextRecord("en", "x".repeat(4001))))
        assertEquals("url", KeecoSystemData.decode(NdefRecord.createUri("https://example.com/path"))!!.getString("kind"))
        val file = File.createTempFile("fixture", ".jpg", context.cacheDir)
        try {
            file.writeText("bad photo")
            assertTrue(runCatching { KeecoCapture.photo(file) }.isFailure)
            val image = Bitmap.createBitmap(80, 100, Bitmap.Config.ARGB_8888)
            file.outputStream().use { assertTrue(image.compress(Bitmap.CompressFormat.JPEG, 90, it)) }
            image.recycle()
            val captured = KeecoCapture.photo(file)
            assertEquals("image/jpeg", captured.mediaType)
            val decoded = BitmapFactory.decodeByteArray(captured.bytes, 0, captured.bytes.size)
            assertEquals(80, decoded.width)
            decoded.recycle()
        } finally { file.delete() }
    }

    @Test fun scopedAndHistoricalSchedulesRemainSeparate() {
        assumeTrue(context.packageName.endsWith(".acceptance"))
        val prefs = context.getSharedPreferences("keeco-device-notifications", Context.MODE_PRIVATE)
        val initial = prefs.getString("pending", null)
        assumeTrue(initial == null || initial == "{}")
        val pending = JSONObject()
        fun add(key: String, owner: String?, rings: Boolean) {
            pending.put(key, JSONObject().put("account", owner).put("rings", rings).put("at", 1999999999000L).put("title", key))
        }
        add("one", "owner-a", false)
        add("two", "owner-b", false)
        add("alarm-a", "owner-a", true)
        add("alarm-b", "owner-b", true)
        add("old-alarm", null, true)
        add("old-notification", null, false)
        try {
            assertTrue(prefs.edit().putString("pending", pending.toString()).commit())
            assertEquals(listOf("one"), KeecoDeviceNotifications.notifications(context, "owner-a").map { it.getString("ref") })
            assertEquals(listOf("alarm-b"), KeecoDeviceNotifications.alarms(context, "owner-b").map { it.first })
            assertTrue(KeecoDeviceNotifications.notifications(context, "").isEmpty())
            assertFalse(KeecoDeviceNotifications.cancel(context, "owner-a", "two", false))
            assertFalse(KeecoDeviceNotifications.cancel(context, "owner-b", "alarm-a", true))
            assertFalse(KeecoDeviceNotifications.cancel(context, "owner-a", "alarm-a", false))
            assertFalse(KeecoDeviceNotifications.cancel(context, "owner-b", "old-notification", false))
            assertEquals(6, KeecoDeviceNotifications.pendingKeys(context).size)
        } finally { prefs.edit().putString("pending", initial).commit() }
    }

    @Test fun unapprovedAndDeviceOnlyRequestsKeepTheDeviceSheet() {
        assumeTrue(context.packageName.endsWith(".acceptance"))
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        val native = KeecoDeviceFacilities()
        val automation = instrumentation.uiAutomation
        val fixtures = mapOf(
            "app.open" to JSONObject().put("packageName", "org.example"),
            "audio.record" to JSONObject().put("seconds", 1),
            "screen.record" to JSONObject().put("seconds", 1),
            "camera.capture" to JSONObject().put("kind", "photo"),
            "note.create" to JSONObject().put("title","测试").put("body","示例"),
            "speech.speak" to JSONObject().put("text","测试"),
            "speech.recognize" to JSONObject(),
            "maps.open" to JSONObject().put("latitude", 31.2).put("longitude", 121.5).put("mode", "walk"),
            "maps.lookup" to JSONObject().put("query", "广场"),
            "mail.compose" to JSONObject().put("to", "demo@example.com").put("subject", "确认").put("body", "内容"),
            "timer.start" to JSONObject().put("seconds", 60).put("label", "计时"),
            "clock.alarm" to JSONObject().put("hour", 8).put("minute", 30).put("label", "测试"),
            "health.summary" to JSONObject().put("startMs", 1).put("endMs", 100).put("kind", "sleep"),
            "steps.counter" to JSONObject(), "nfc.read" to JSONObject(), "usb.read" to JSONObject(),
            "mediaSessions.read" to JSONObject(), "media.control" to JSONObject().put("packageName", "org.example").put("command", "pause"),
            "notifications.read" to JSONObject(), "shortcut.pin" to JSONObject(), "widget.pin" to JSONObject(), "tile.add" to JSONObject()
        )
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            try {
                val available = KeecoSystemTask.available(context)
                assertTrue("app.open" in available)
                for ((action, input) in fixtures) {
                    if (action !in available) continue
                    assertEquals(Lifecycle.State.RESUMED, scenario.state)
                    if (action !in setOf("shortcut.pin", "widget.pin", "tile.add")) input.put("approved", true)
                    val request = JSONObject().put("action", action).put("input", input)
                        .put("approved", action !in KeecoDeviceData.approvable).put("accountScope", "test-owner")
                    val started = JSONObject(native.call("start", request.toString()))
                    val params = JSONObject().put("id", started.getInt("value")).toString()
                    var result = "pending"
                    val deadline = SystemClock.elapsedRealtime() + 6000
                    while (SystemClock.elapsedRealtime() < deadline && result == "pending") {
                        val window = automation.rootInActiveWindow
                        if (window?.packageName == context.packageName) {
                            window.findAccessibilityNodeInfosByViewId("android:id/button2")
                                .firstOrNull { it.text == "取消" }?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                        }
                        SystemClock.sleep(120)
                        result = JSONObject(native.call("poll", params)).getJSONObject("value").getString("status")
                    }
                    assertEquals(action, "cancelled", result)
                    native.call("release", params)
                }
            } finally { native.call("close", "{}") }
        }
    }
}
