package ac.cn.tlaic.keeco

import android.app.role.RoleManager
import android.os.ParcelFileDescriptor
import org.json.JSONArray
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.After
import org.junit.Test
import org.junit.FixMethodOrder
import org.junit.runners.MethodSorters
import java.util.UUID

@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class KeecoAssistantInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation
    private lateinit var activity: ActivityScenario<MainActivity>
    private lateinit var native: KeecoDeviceFacilities
    private val owner = "assistant-" + UUID.randomUUID()

    @Before fun setup() {
        val options = InstrumentationRegistry.getArguments()
        assumeTrue(options.getString("isolatedDevice") == "1" && options.getString("isolatedAssistant") == "1")
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34)
        activity = ActivityScenario.launch(MainActivity::class.java)
        native = KeecoDeviceFacilities(app)
        assertTrue(call("describe").getBoolean("assistantSession"))
        bind()
    }

    @After fun cleanup() {
        if (::native.isInitialized) {
            native.call("assistant.session", "{}")
            native.call("close", "{}")
        }
        if (::activity.isInitialized) activity.close()
    }

    private fun call(operation: String, input: JSONObject = JSONObject()) =
        JSONObject(native.call(operation, input.toString())).getJSONObject("value")

    private fun bind(account: String = owner, until: Long = System.currentTimeMillis() + 120000L) {
        val request = JSONObject().put("accountScope", account).put("expiresAt", until)
        assertFalse(JSONObject(native.call("assistant.session", request.toString())).has("error"))
    }

    private fun start(action: String, account: String = owner): JSONObject {
        val request = JSONObject().put("accountScope", account).put("action", "assistant.$action").put("input", JSONObject())
        return JSONObject().put("id", JSONObject(native.call("start", request.toString())).getInt("value"))
    }

    private fun await(label: String, ready: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + 9000
        while (!ready()) {
            if (SystemClock.elapsedRealtime() > until) fail(label)
            SystemClock.sleep(120)
        }
    }

    private fun poll(id: JSONObject): JSONObject {
        var result = JSONObject()
        await("assistant result") {
            result = call("poll", id)
            result.optString("status") != "pending"
        }
        return result
    }

    private fun consume(id: JSONObject): JSONObject =
        try { poll(id) } finally { native.call("release", id.toString()) }

    private fun perform(action: String) = consume(start(action))

    private fun held() = app.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_ASSISTANT)

    private fun node(label: String) = ui.rootInActiveWindow?.findAccessibilityNodeInfosByText(label)
        ?.firstOrNull { it.text?.toString()?.equals(label, ignoreCase = true) == true }

    private fun click(label: String) {
        await("button: $label") {
            generateSequence(node(label)) { it.parent }.firstOrNull { it.isClickable }
                ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
        SystemClock.sleep(420)
    }

    private fun key(name: String) {
        require(name in setOf("BACK", "ASSIST"))
        ParcelFileDescriptor.AutoCloseInputStream(ui.executeShellCommand("input keyevent KEYCODE_$name")).use { it.readBytes() }
        SystemClock.sleep(520)
    }

    private fun waitForApp() {
        await("return to KeeCo") { ui.rootInActiveWindow?.packageName == app.packageName && node("向 KeeCo 提问") == null }
    }

    private fun ensureAssistant() {
        if (held()) return
        val request = start("request")
        click("Default digital assistant app")
        click(app.applicationInfo.loadLabel(app.packageManager).toString())
        click("OK")
        await("actual role") { held() }
        key("BACK")
        key("BACK")
        waitForApp()
        assertTrue(consume(request).getJSONObject("data").getBoolean("held"))
    }

    private fun launch(text: String = "这份材料的重点是什么？") {
        app.startActivity(Intent(Intent.ACTION_ASSIST).setPackage(app.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra(Intent.EXTRA_ASSIST_PACKAGE, "org.example.reader")
            .putExtra(Intent.EXTRA_ASSIST_CONTEXT, Bundle().apply {
                putString(Intent.EXTRA_TEXT, text)
                putString("other", "hidden")
            })
            .putExtra(Intent.EXTRA_TEXT, "untrusted"))
        await("preview") { node("向 KeeCo 提问") != null }
        assertNull(node("untrusted"))
        assertNull(node("hidden"))
        assertFalse(checkNotNull(node("附上应用提供的文字")).isChecked)
        assertFalse(checkNotNull(node("附上应用标识")).isChecked)
    }

    private fun renderFixtureChoice() {
        if (InstrumentationRegistry.getArguments().getString("screenshots") != "1") return
        assertNotNull(node("这份材料的重点是什么？"))
        instrumentation.runOnMainSync {
            val button = android.R.id.button1
            val view = android.view.inspector.WindowInspector.getGlobalWindowViews().single {
                it.findViewById<android.widget.Button>(button)?.text == "加入草稿"
            }
            val bitmap = android.graphics.Bitmap.createBitmap(view.width, view.height, android.graphics.Bitmap.Config.ARGB_8888)
            try {
                view.draw(android.graphics.Canvas(bitmap))
                java.io.File(app.cacheDir, "assistant-preview.png").outputStream().use {
                    check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
                }
            } finally { bitmap.recycle() }
        }
    }

    private fun choose() {
        launch()
        click("附上应用提供的文字")
        renderFixtureChoice()
        click("加入草稿")
        waitForApp()
    }

    @Test fun assistantChoiceMayBeDeclinedOnFreshDevice() {
        // Revoking through Android settings kills the process. Run before granting the role.
        assumeTrue(!held())
        assertFalse(call("describe").has("communicationSignalsPaused"))
        assertFalse(call("describe").has("assistantPending"))
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
        assertNull(KeecoAssistant.preview(app) {})
        assertFalse(perform("status").getJSONObject("data").getBoolean("held"))
        val declined = start("request")
        await("settings") { node("Default digital assistant app") != null }
        key("BACK")
        waitForApp()
        assertEquals("cancelled", consume(declined).getString("status"))
    }

    @Test fun assistantGrantIsVerifiedAndSettingsNeverRetainPriorContent() {
        ensureAssistant()
        assertTrue(perform("status").getJSONObject("data").getBoolean("held"))
        assertTrue(perform("request").getJSONObject("data").getBoolean("held"))
        assertTrue(call("describe").getBoolean("communicationSignalsPaused"))
        choose()
        assertTrue(call("describe").getBoolean("assistantPending"))
        assertEquals("opened", perform("settings").getString("status"))
        await("settings") { node("Default digital assistant app") != null }
        key("BACK")
        waitForApp()
        assertFalse(call("describe").has("assistantPending"))
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
        assertTrue(perform("status").getJSONObject("data").getBoolean("held"))
    }

    @Test fun hardwareAssistantAndExplicitSelectionDeliverOnlyOnce() {
        ensureAssistant()
        key("ASSIST")
        click("仅提问")
        waitForApp()
        val question = perform("take").getJSONObject("data")
        assertTrue(question.getBoolean("pending"))
        assertFalse(question.has("text"))
        launch()
        click("取消")
        waitForApp()
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
        choose()
        assertTrue(call("describe").getBoolean("assistantPending"))
        assertEquals("assistant_session_expired", consume(start("take", "other")).getString("code"))
        val take = start("take")
        val text = poll(take).getJSONObject("data")
        assertTrue(text.getBoolean("pending"))
        assertEquals("这份材料的重点是什么？", text.getString("text"))
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
        native.call("release", take.toString())
        assertFalse(call("describe").has("assistantPending"))
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
    }

    @Test fun coldHandOffNeedsFreshVerificationForTheSameOwner() {
        ensureAssistant()
        native.call("close", "{}")
        native = KeecoDeviceFacilities(app)
        choose()
        assertFalse(call("describe").has("assistantPending"))
        bind()
        assertTrue(perform("take").getJSONObject("data").getBoolean("pending"))
        native.call("close", "{}")
        native = KeecoDeviceFacilities(app)
        choose()
        bind("other")
        bind()
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
        choose()
        val take = start("take")
        assertTrue(poll(take).getJSONObject("data").getBoolean("pending"))
        native.call("assistant.session", "{}")
        assertEquals("assistant_session_expired", consume(take).getString("code"))
        assertNull(KeecoAssistant.preview(app) {})
        bind()
        choose()
        bind(until = System.currentTimeMillis() + 200L)
        SystemClock.sleep(300L)
        bind()
        assertFalse(perform("take").getJSONObject("data").getBoolean("pending"))
    }

    @Test fun oversizedCombinationKeepsTheFirstChoice() {
        ensureAssistant()
        launch("a".repeat(2000))
        click("附上应用标识")
        click("附上应用提供的文字")
        assertTrue(checkNotNull(node("附上应用标识")).isChecked)
        assertFalse(checkNotNull(node("附上应用提供的文字")).isChecked)
        click("加入草稿")
        waitForApp()
        assertEquals("org.example.reader", perform("take").getJSONObject("data").getString("text"))
    }

    @Test fun roleCannotActivateSmsOrCallSignals() {
        ensureAssistant()
        val data = JSONObject().put("sms", JSONArray().put("sms"))
            .put("calls", JSONArray().put("calls")).put("notifications", JSONArray().put("test"))
        KeecoDeviceSignals.recheckCommunication(app, data)
        assertEquals(0, data.getJSONArray("sms").length())
        assertEquals(0, data.getJSONArray("calls").length())
        assertEquals("test", data.getJSONArray("notifications").getString(0))
    }
}
