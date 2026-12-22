package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import android.content.ContentUris
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class KeecoSystemFilesInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val resolver get() = context.contentResolver
    private val owner = "acceptance-fixture"
    private val ref = "019c0000-0000-7000-8000-000000000001"
    private val name = "KeeCo-acceptance-" + SystemClock.elapsedRealtimeNanos() + ".txt"
    private val bytes = "隔离测试".toByteArray()
    private lateinit var native: KeecoDeviceFacilities
    private lateinit var scenario: ActivityScenario<MainActivity>

    @Before fun start() {
        assumeTrue(context.packageName.endsWith(".acceptance"))
        assumeTrue(Build.VERSION.SDK_INT >= 29 && Build.MODEL.startsWith("Android SDK built for"))
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        native = KeecoDeviceFacilities(context)
        scenario = ActivityScenario.launch(MainActivity::class.java)
    }

    @After fun stop() {
        if (::native.isInitialized) native.call("close", "{}")
        if (::scenario.isInitialized) scenario.close()
    }

    private fun choose(title: String, approve: Boolean): Boolean {
        val window = instrumentation.uiAutomation.rootInActiveWindow ?: return false
        if (window.packageName != context.packageName ||
            window.findAccessibilityNodeInfosByText(title).none { it.text == title }) return false
        val button = if (approve) "android:id/button1" else "android:id/button2"
        return window.findAccessibilityNodeInfosByViewId(button)
            .firstOrNull { it.isClickable }
            ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
    }

    private fun invoke(action: String, title: String, upload: Boolean = false, approve: Boolean = true): JSONObject {
        val input = JSONObject()
        val envelope = JSONObject().put("accountScope", owner).put("action", action).put("input", input).put("approved", action != "downloads.open")
        if (upload) input.put("attachmentId", "019c0000-0000-7000-8000-000000000002")
        if (action == "provider.publish") envelope.put("publicationRef", ref)
        if (action == "provider.remove") input.put("ref", ref)
        val started = JSONObject(native.call("start", envelope.toString()))
        assertTrue("$action $started", started.has("value"))
        val id = started.getInt("value")
        val params = JSONObject().put("id", id).toString()
        try {
            if (upload) {
                val append = JSONObject(params).put("offset", 0).put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                assertTrue(JSONObject(native.call("append", append.toString())).has("value"))
                val show = JSONObject(params).put("name", name).put("mediaType", "text/plain")
                assertTrue(JSONObject(native.call("present", show.toString())).has("value"))
            }
            val deadline = SystemClock.elapsedRealtime() + 7500
            var clicked = false
            do {
                val result = JSONObject(native.call("poll", params)).getJSONObject("value")
                if (result.getString("status") != "pending") {
                    assertTrue("$action did not ask: $result", clicked)
                    return result
                }
                if (!clicked) clicked = choose(title, approve)
                SystemClock.sleep(100)
            } while (SystemClock.elapsedRealtime() < deadline)
            error("$action timed out")
        } finally { native.call("release", params) }
    }

    private fun awaitTrustedOwner() {
        // Let the application's real trusted issuer finish booting before starting the isolated fixture.
        val deadline = SystemClock.elapsedRealtime() + 45000
        while (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.NOT_READY &&
            SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(100)
        assertEquals(TrustedHostHolder.Readiness.READY, TrustedHostHolder.currentReadiness())
    }

    @Test fun trustedHostReportsAndAuthorizesAndroidActions() {
        awaitTrustedOwner()
        val response = TrustedHostHolder.invokeIfHeld("device.describe", "{}")!!.get(30, TimeUnit.SECONDS)
        assertTrue(response.ok)
        val actions = (response.result as Map<*, *>)["actions"] as List<*>
        for (action in listOf("provider.publish", "provider.list", "provider.remove", "downloads.save", "downloads.open",
            "app.open", "screen.record", "notifications.read", "notification.cancel"))
            assertTrue("missing trusted action: " + action, action in actions)
        assertFalse("focus.read" in actions)
        val arbitraryUrl = """{"action":"downloads.save","input":{"url":"https://example.com"}}"""
        val refusal = TrustedHostHolder.invokeIfHeld("device.start", arbitraryUrl)!!.get(30, TimeUnit.SECONDS)
        assertTrue(refusal.ok)
        assertEquals(false, (refusal.result as Map<*, *>)["ok"])
        // Account-switch fixtures deliberately revoke every published URI. Exercise the
        // process owner's publication lease in a separate, freshly started instrumentation.
        val fresh = InstrumentationRegistry.getArguments().getString("freshProviderProcess") == "1"
        val action = if (fresh) "provider.list" else "notifications.read"
        val start = JSONObject().put("action", action).put("input", JSONObject()).toString()
        val admission = TrustedHostHolder.invokeIfHeld("device.start", start)!!.get(30, TimeUnit.SECONDS)
        val job = admission.result as Map<*, *>
        assertTrue("trusted admission: " + job["code"], job["id"] is String)
        val handle = JSONObject().put("id", job["id"]).toString()
        try {
            val deadline = SystemClock.elapsedRealtime() + 10000
            var clicked = false
            do {
                if (!clicked) clicked = choose(if (fresh) "查看临时共享" else "查看 KeeCo 通知", true)
                SystemClock.sleep(100)
                val result = TrustedHostHolder.invokeIfHeld("device.poll", handle)!!.get(30, TimeUnit.SECONDS)
                val status = result.result as Map<*, *>
                if (status["status"] == "pending") continue
                assertEquals("trusted response: " + status["code"], "completed", status["status"])
                assertTrue(clicked)
                assertEquals(emptyList<Any>(), (status["data"] as Map<*, *>)[if (fresh) "files" else "notifications"])
                return
            } while (SystemClock.elapsedRealtime() < deadline)
            error("trusted request timed out")
        } finally { TrustedHostHolder.invokeIfHeld("device.cancel", handle)?.get(30, TimeUnit.SECONDS) }
    }

    @Test fun managedThroughTheNativeBridge() {
        awaitTrustedOwner()
        val session = JSONObject().put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + 60000)
        native.call("provider.session", session.toString())
        val spoof = JSONObject().put("action", "provider.publish").put("input", JSONObject().put("accountScope", owner).put("publicationRef", ref))
        assertTrue(JSONObject(native.call("start", spoof.toString())).has("error"))
        assertTrue(JSONObject(native.call("start", spoof.put("accountScope", owner).toString())).has("error"))
        assertEquals("cancelled", invoke("provider.publish", "临时发布到系统文件选择器", true, false).getString("status"))
        assertNull(KeecoPublishedDocuments.root())
        val result = invoke("provider.publish", "临时发布到系统文件选择器", true)
        assertEquals("completed", result.getString("status"))
        assertEquals(ref, result.getString("ref"))
        val files = invoke("provider.list", "查看临时共享").getJSONObject("data").getJSONArray("files")
        assertEquals(1, files.length())
        val first = files.getJSONObject(0)
        assertEquals(name, first.getString("name"))
        assertEquals(bytes.size, first.getInt("sizeBytes"))
        assertEquals(ref, first.getString("ref"))
        val removed = invoke("provider.remove", "撤回共享副本")
        assertEquals(removed.toString(), "completed", removed.getString("status"))
        assertNull(KeecoPublishedDocuments.root())
    }

    private fun fixtureUris(): List<Uri> {
        val base = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        return resolver.query(base, arrayOf(MediaStore.Downloads._ID),
            MediaStore.Downloads.DISPLAY_NAME + "=?", arrayOf(name), null)!!.use { cursor ->
            buildList { while (cursor.moveToNext()) add(ContentUris.withAppendedId(base, cursor.getLong(0))) }
        }
    }

    @Test fun saveAndCleanOnlyAnAppOwnedFixture() {
        assertTrue(fixtureUris().isEmpty())
        try {
            assertTrue(runCatching {
                KeecoDownloads.stage(resolver, name, "text/plain", ByteArray(100000)) { it == 0 }
            }.isFailure)
            assertTrue(fixtureUris().isEmpty())
            assertEquals("cancelled", invoke("downloads.save", "保存到系统下载目录", true, false).getString("status"))
            assertTrue(fixtureUris().isEmpty())
            assertEquals("completed", invoke("downloads.save", "保存到系统下载目录", true).getString("status"))
            val uri = fixtureUris().single()
            resolver.query(uri, arrayOf(MediaStore.Downloads.IS_PENDING, MediaStore.Downloads.RELATIVE_PATH), null, null, null)!!.use {
                assertTrue(it.moveToFirst())
                assertEquals(0, it.getInt(0))
                assertEquals("Download/KeeCo/", it.getString(1))
            }
            assertArrayEquals(bytes, resolver.openInputStream(uri)!!.use { it.readBytes() })
        } finally { fixtureUris().forEach { resolver.delete(it, null, null) } }
        assertTrue(fixtureUris().isEmpty())
    }

    @Test fun systemDownloadsHandoff() {
        assertEquals("opened", invoke("downloads.open", "打开系统下载列表").getString("status"))
        val automation = instrumentation.uiAutomation
        val deadline = SystemClock.elapsedRealtime() + 4000
        do {
            if (automation.rootInActiveWindow?.packageName == "com.android.documentsui") {
                automation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK)
                return
            }
            SystemClock.sleep(100)
        } while (SystemClock.elapsedRealtime() < deadline)
        error("system Files was not opened")
    }
}
