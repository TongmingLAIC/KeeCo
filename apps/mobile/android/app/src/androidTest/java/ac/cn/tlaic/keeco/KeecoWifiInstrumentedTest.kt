package ac.cn.tlaic.keeco

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.os.Build
import androidx.core.view.drawToBitmap
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inspector.WindowInspector
import android.widget.Button
import android.widget.EditText
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.UUID

/** Only a disposable, offline emulator may be offered a generated, unreachable test network. */
class KeecoWifiInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation
    private val native = KeecoDeviceFacilities(app)
    private val testName = "KeeCoFixture-" + UUID.randomUUID().toString().take(10)
    private val testPhrase = UUID.randomUUID().toString()
    private val account = "local-fixture"
    private fun call(op: String, args: JSONObject = JSONObject()) = JSONObject(native.call(op, args.toString()))

    private fun waitFor(label: String, ready: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + 45000
        while (!ready()) {
            if (SystemClock.elapsedRealtime() > end) fail(label)
            SystemClock.sleep(130)
        }
    }

    private fun bind(owner: String = account) {
        val session = JSONObject().put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + 150000)
        assertFalse(call("wifiSetup.session", session).has("error"))
    }

    private fun request(action: String) = JSONObject().put("action", "wifiSetup.$action")
        .put("accountScope", account).put("personal", true).put("input", JSONObject())

    private fun start(action: String): JSONObject {
        val reply = call("start", request(action))
        assertFalse(reply.has("error"))
        return JSONObject().put("id", reply.getInt("value"))
    }

    private fun await(id: JSONObject, release: Boolean = true): JSONObject {
        var result = JSONObject()
        waitFor("waiting for native receipt") {
            result = call("poll", id).getJSONObject("value")
            result.optString("status") != "pending"
        }
        assertFalse(result.toString().contains(testName) || result.toString().contains(testPhrase))
        if (release) call("release", id)
        instrumentation.waitForIdleSync()
        return result
    }

    private fun fields(view: View): List<EditText> = when (view) {
        is EditText -> listOf(view)
        is ViewGroup -> (0 until view.childCount).flatMap { fields(view.getChildAt(it)) }
        else -> emptyList()
    }

    private fun form(submit: Boolean, preview: Boolean = false): List<EditText> {
        var inputs = emptyList<EditText>()
        waitFor("native form missing") {
            instrumentation.runOnMainSync {
                val window = WindowInspector.getGlobalWindowViews().singleOrNull {
                    it.isShown && it.width > 0 && it.height > 0 &&
                        it.findViewById<View>(android.R.id.button1) != null && fields(it).size == 2
                } ?: return@runOnMainSync
                val flags = (window.layoutParams as WindowManager.LayoutParams).flags
                assertTrue(flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
                val button = window.findViewById<Button>(android.R.id.button1)
                inputs = fields(window)
                val (name, password) = inputs
                if (preview && InstrumentationRegistry.getArguments().getString("emptyPreview") == "1") {
                    // Only this app's own empty form on the isolated AVD. Never capture input or system UI.
                    check(inputs.all { it.text.isEmpty() })
                    val bitmap = window.drawToBitmap()
                    app.openFileOutput("empty-wifi.png", 0).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                    bitmap.recycle()
                }
                assertTrue(inputs.all { !it.isSaveEnabled && !it.isSaveFromParentEnabled &&
                    it.importantForAutofill == View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS &&
                    it.importantForContentCapture == View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS })
                assertFalse(button.isEnabled)
                name.setText(testName)
                password.setText("x")
                assertFalse(button.isEnabled)
                password.setText(testPhrase)
                assertTrue(button.isEnabled)
                if (submit) button.performClick()
            }
            inputs.isNotEmpty()
        }
        return inputs
    }

    private fun verifyCleared(inputs: List<EditText>) {
        instrumentation.runOnMainSync { assertTrue(inputs.all { it.text.isEmpty() }) }
    }

    private fun androidSelection(id: JSONObject, accept: Boolean) {
        waitFor("system Wi-Fi confirmation") {
            if (call("poll", id).getJSONObject("value").getString("status") != "pending") return@waitFor true
            val root = ui.rootInActiveWindow ?: return@waitFor false
            if (root.packageName != "com.android.settings") return@waitFor false
            if (!accept) return@waitFor ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
            val save = root.findAccessibilityNodeInfosByText("Save").firstOrNull {
                it.isEnabled && it.isClickable && it.text?.toString().equals("save", ignoreCase = true)
            }
            save?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
        waitFor("return from settings") { ui.rootInActiveWindow?.packageName == app.packageName }
    }

    @Test fun theSystemAndLocalUserOwnEverySecretAndDecision() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedWifi") == "1")
        assumeTrue(Build.VERSION.SDK_INT == 36 && Build.PRODUCT == "sdk_phone64_arm64" &&
            app.packageName == "ac.cn.tlaic.keeco.acceptance")
        assumeTrue(!KeecoWifiConnection.mayReadName(app) && !KeecoWifiConnection.read(app, false).connected)
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                val declared = call("describe").getJSONObject("value")
                assertTrue(declared.optBoolean("wifiSetupSession"))
                for (action in listOf("status", "settings", "save"))
                    assertTrue(declared.getJSONArray("actions").toString().contains("wifiSetup.$action"))
                assertTrue(call("start", request("save").put("personal", false)).has("error"))
                assertTrue(call("start", request("save").put("approved", true)).has("error"))
                assertEquals("wifi_session_expired", await(start("status")).optString("code"))
                bind()
                assertTrue(call("start", request("save").apply {
                    getJSONObject("input").put("ssid", "not-accepted")
                }).has("error"))
                val status = start("status")
                val current = await(status, false).getJSONObject("data")
                assertEquals(2, current.length())
                assertFalse(current.getBoolean("connected") || current.getBoolean("validated"))
                bind("other-fixture")
                assertEquals("wifi_session_expired", await(status).optString("code"))
                bind()
                val old = start("save")
                val draft = form(false, preview = true)
                call("wifiSetup.session")
                bind()
                assertEquals("wifi_session_expired", await(old).optString("code"))
                verifyCleared(draft)
                val panel = start("settings")
                assertEquals("opened", await(panel).optString("status"))
                waitFor("system panel") { ui.rootInActiveWindow?.packageName == "com.android.settings" }
                ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                waitFor("return to KeeCo") { ui.rootInActiveWindow?.packageName == app.packageName }
                SystemClock.sleep(350)
                val rejected = start("save")
                verifyCleared(form(true))
                androidSelection(rejected, false)
                assertEquals("cancelled", await(rejected).optString("status"))
                for (pass in 0..1) {
                    val save = start("save")
                    verifyCleared(form(true))
                    androidSelection(save, true)
                    val receipt = await(save)
                    assertEquals(receipt.optString("code"), "completed", receipt.optString("status"))
                    val result = receipt.getJSONObject("data")
                    assertEquals(2, result.length())
                    val outcome = result.getString("outcome")
                    assertTrue(outcome == "saved" || pass == 1 && outcome == "exists")
                    assertEquals("unknown", result.getString("target"))
                    instrumentation.sendStatus(0, android.os.Bundle().apply { putString("stream", "\nAndroid save receipt #$pass $outcome, target unknown\n") })
                }
                assertFalse(KeecoWifiConnection.mayReadName(app))
            } finally { call("close") }
        }
    }
}
