package ac.cn.tlaic.keeco

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.view.accessibility.AccessibilityManager
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.util.UUID

class KeecoMagnifierInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val owner = UUID.randomUUID().toString()
    private val native by lazy { KeecoDeviceFacilities(app) }

    private fun call(op: String, data: JSONObject = JSONObject()) = JSONObject(native.call(op, data.toString()))
    private fun request(action: String = "status", input: JSONObject = JSONObject()) = JSONObject()
        .put("action", "magnifier.$action").put("input", input).put("accountScope", owner).put("personal", true)
    private fun bind(duration: Long = 60000) = call("magnifier.session", JSONObject()
        .put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + duration))
    private fun read(id: JSONObject) = call("poll", id).getJSONObject("value")
    private fun result(id: JSONObject, timeout: Long = 5000): JSONObject {
        val end = SystemClock.elapsedRealtime() + timeout
        while (SystemClock.elapsedRealtime() < end) {
            val reply = read(id)
            if (reply.getString("status") != "pending") return reply
            SystemClock.sleep(50)
        }
        error("No terminal result")
    }

    @Before fun isolated() {
        assumeTrue(args.getString("isolatedDevice") == "1" && args.getString("isolatedMagnifier") == "1")
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance.magnifier" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34)
    }

    @Test fun androidRegistersOnlyMagnificationWithoutAccessibilityEvents() {
        assertTrue(KeecoMagnifierService.supported(app))
        val service = app.getSystemService(AccessibilityManager::class.java).installedAccessibilityServiceList
            .single {
                val info = it.resolveInfo.serviceInfo
                info.packageName == app.packageName && info.name == KeecoMagnifierService::class.java.name
            }
        assertEquals(AccessibilityServiceInfo.CAPABILITY_CAN_CONTROL_MAGNIFICATION, service.capabilities)
        assertEquals(0, service.eventTypes)
        assertEquals(0, service.flags)
        if (Build.VERSION.SDK_INT >= 31) assertFalse(service.isAccessibilityTool)
    }

    @Test fun requiresPersonalEnvelopeAndSameLiveSession() {
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                val description = call("describe").getJSONObject("value")
                assertTrue(description.getBoolean("magnifierSession"))
                val actions = description.getJSONArray("actions")
                assertEquals(KeecoMagnifierService.actions, (0 until actions.length()).map(actions::getString)
                    .filter { it.startsWith("magnifier.") }.toSet())
                assertTrue(call("start", request().put("personal", false)).has("error"))
                assertTrue(call("start", request().put("approved", true)).has("error"))
                assertTrue(call("start", request().put("input", JSONObject().put("accountScope", owner))).has("error"))
                assertFalse(bind().has("error"))
                val other = request().put("accountScope", UUID.randomUUID().toString())
                val denied = JSONObject().put("id", call("start", other).getInt("value"))
                assertEquals("magnifier_session_expired", read(denied).getString("code"))
                call("release", denied)
                val job = JSONObject().put("id", call("start", request()).getInt("value"))
                val result = result(job)
                assertEquals("completed", result.getString("status"))
                val status = result.getJSONObject("data")
                assertFalse(status.getBoolean("controlled"))
                if (!status.getBoolean("connected")) {
                    assertFalse(status.getBoolean("active"))
                    assertEquals(1.0, status.getDouble("scale"), 0.0)
                }
                call("magnifier.session")
                bind()
                assertEquals("magnifier_session_expired", read(job).getString("code"))
                call("release", job)
            } finally { call("close") }
        }
    }

    @Test fun manualConfirmationAndExpiryRestore() {
        // Requires manual opt-in in Android settings and a real tap on KeeCo's review.
        assumeTrue(args.getString("confirmMagnification") == "1")
        fun perform(input: JSONObject): JSONObject {
            val id = JSONObject().put("id", call("start", input).getInt("value"))
            try {
                val reply = result(id, 45000)
                assertEquals(reply.toString(), "completed", reply.getString("status"))
                return reply.getJSONObject("data")
            } finally { call("release", id) }
        }
        ActivityScenario.launch(MainActivity::class.java).use { scene ->
            try {
                // Instrumentation restarts the app process. Enable the service only after that restart.
                scene.onActivity { it.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
                val deadline = SystemClock.elapsedRealtime() + 90000
                SystemClock.sleep(1200)
                while (scene.state != Lifecycle.State.RESUMED && SystemClock.elapsedRealtime() < deadline) {
                    SystemClock.sleep(200)
                }
                assertEquals(Lifecycle.State.RESUMED, scene.state)
                SystemClock.sleep(3000)
                bind()
                val end = SystemClock.elapsedRealtime() + 8000
                var initial = perform(request())
                while (!initial.getBoolean("connected") && SystemClock.elapsedRealtime() < end) {
                    SystemClock.sleep(300)
                    initial = perform(request())
                }
                assertTrue(initial.getBoolean("connected"))
                assertFalse(initial.getBoolean("active"))
                val enlarged = perform(request("set", JSONObject().put("scale", 2)))
                assertTrue(enlarged.getBoolean("active") && enlarged.getBoolean("controlled"))
                assertEquals(2.0, enlarged.getDouble("scale"), 0.01)
                bind(2000)
                SystemClock.sleep(2600)
                bind()
                val restored = perform(request())
                assertTrue(restored.getBoolean("connected"))
                assertFalse(restored.getBoolean("active") || restored.getBoolean("controlled"))
                assertEquals(1.0, restored.getDouble("scale"), 0.0)
            } finally { call("close") }
        }
    }
}
