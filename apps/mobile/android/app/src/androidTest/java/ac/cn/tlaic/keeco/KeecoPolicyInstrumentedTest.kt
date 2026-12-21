package ac.cn.tlaic.keeco

import android.accessibilityservice.AccessibilityService
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Provisioning, credential entry and cleanup are external, restricted to a disposable AVD. */
class KeecoPolicyInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation
    private val args = InstrumentationRegistry.getArguments()
    private val native = KeecoDeviceFacilities(app)
    private val account = "test-local-owner"
    private val scope = args.getString("scope", "device")
    private val admin = ComponentName(app, "ac.cn.tlaic.keeco.KeecoDeviceAdminReceiver")
    private val policies get() = app.getSystemService(DevicePolicyManager::class.java)
    private val managed = "ac.cn.tlaic.keeco.acceptance.managed"

    private fun call(op: String, value: JSONObject = JSONObject()) = JSONObject(native.call(op, value.toString()))

    private fun await(label: String, condition: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + 75000L
        while (!condition()) {
            if (SystemClock.elapsedRealtime() > until) fail(label)
            SystemClock.sleep(90)
        }
    }

    private fun session(owner: String = account, ttl: Long = 180000L) {
        val value = JSONObject().put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + ttl)
        assertFalse(call("devicePolicy.session", value).has("error"))
    }

    private fun envelope(blocked: Boolean? = null, target: String = scope) = JSONObject()
        .put("action", if (blocked == null) "devicePolicy.status" else "devicePolicy.capture")
        .put("accountScope", account).put("personal", true)
        .put("input", JSONObject().apply { if (blocked != null) put("scope", target).put("blocked", blocked) })

    private fun start(request: JSONObject): JSONObject {
        val id = call("start", request)
        assertFalse(id.toString(), id.has("error"))
        return JSONObject().put("id", id.getInt("value"))
    }

    private fun result(id: JSONObject, release: Boolean = true): JSONObject {
        var value = JSONObject()
        await("operation pending") {
            value = call("poll", id).getJSONObject("value")
            value.getString("status") != "pending"
        }
        if (release) {
            call("release", id)
            instrumentation.waitForIdleSync()
        }
        return value
    }

    private fun verify(value: JSONObject) {
        assertEquals(value.toString(), "completed", value.getString("status"))
        val data = value.getJSONObject("data")
        assertEquals(scope, data.getString("scope"))
        assertEquals(policies.getScreenCaptureDisabled(admin), data.getBoolean("captureBlocked"))
        assertEquals(policies.getScreenCaptureDisabled(null), data.getBoolean("captureEnforced"))
    }

    private fun sheet(action: String? = null) {
        await("policy sheet") {
            val root = ui.rootInActiveWindow ?: return@await false
            if (root.packageName != app.packageName) return@await false
            val expected = if (scope == "work") "当前工作资料" else "整台设备（所有用户）"
            if (root.findAccessibilityNodeInfosByText(expected).isEmpty()) return@await false
            if (action == null) return@await true
            root.findAccessibilityNodeInfosByText(action).firstOrNull { it.isClickable && it.isEnabled }
                ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
    }

    @Test fun policyIsBoundToARealOwnerAndTheCurrentPerson() {
        assumeTrue(args.getString("isolatedDevice") == "1" && args.containsKey("isolatedPolicy"))
        assumeTrue(Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT == 36 &&
            app.packageName in setOf("ac.cn.tlaic.keeco.acceptance", managed))
        val mode = args.getString("isolatedPolicy")
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            try {
                val description = call("describe").getJSONObject("value")
                val offered = description.getJSONArray("actions").toString().contains("devicePolicy.")
                assertFalse(description.optBoolean("magnifierSession"))
                if (app.packageName == managed) {
                    assertFalse(description.optBoolean("installerSession"))
                    assertFalse(description.getJSONArray("actions").toString().contains("installer."))
                    assertTrue(call("start", envelope().put("action", "installer.install")).has("error"))
                    scenario.onActivity { activity ->
                        for (action in listOf("status", "check", "download", "install")) {
                            var view: Map<String, Any>? = null
                            KeecoAppUpdate.handle(activity, action, { true }) { view = it }
                            assertEquals("unavailable", view?.get("error"))
                        }
                    }
                }
                if (mode == "absent") {
                    assertFalse(offered)
                    assertFalse(description.optBoolean("devicePolicySession"))
                    assertTrue(call("start", envelope(true)).has("error"))
                    return@use
                }
                assertEquals(managed, app.packageName)
                assertTrue(offered && description.getBoolean("devicePolicySession"))
                assertTrue(policies.isAdminActive(admin))
                assertTrue(if (scope == "work") policies.isProfileOwnerApp(managed) else policies.isDeviceOwnerApp(managed))
                assertEquals("policy_session_expired", result(start(envelope())).getString("code"))
                session()
                val previous = policies.getScreenCaptureDisabled(admin)
                val blocked = !previous
                verify(result(start(envelope())))
                when (mode) {
                    "missingLock" -> assertEquals("policy_auth_required", result(start(envelope(blocked))).getString("code"))
                    "checks" -> {
                        assertTrue(call("start", envelope(blocked).put("personal", false)).has("error"))
                        assertTrue(call("start", envelope(blocked).put("approved", true)).has("error"))
                        assertTrue(call("start", envelope(blocked).apply { remove("personal"); getJSONObject("input").put("personal", true) }).has("error"))
                        val other = if (scope == "device") "work" else "device"
                        assertEquals("target_changed", result(start(envelope(blocked, other))).getString("code"))
                        val old = start(envelope())
                        verify(result(old, false))
                        session("different-person")
                        assertEquals("policy_session_expired", result(old).getString("code"))
                        assertEquals("policy_session_expired", result(start(envelope(blocked))).getString("code"))
                        session()
                        val cancelled = start(envelope(blocked))
                        sheet("取消")
                        assertEquals("cancelled", result(cancelled).getString("status"))
                        val stale = start(envelope(blocked))
                        sheet()
                        call("devicePolicy.session")
                        session()
                        assertEquals("policy_session_expired", result(stale).getString("code"))
                        val expiring = start(envelope(blocked))
                        sheet()
                        session(ttl = 200)
                        SystemClock.sleep(380)
                        assertEquals("policy_session_expired", result(expiring).getString("code"))
                        session()
                    }
                    "enable", "disable", "cancelAuth", "expireAuth" -> {
                        if (mode == "enable") assertTrue(blocked)
                        if (mode == "disable") assertFalse(blocked)
                        val id = start(envelope(blocked))
                        sheet()
                        SystemClock.sleep(1600)
                        sheet("继续验证")
                        if (mode == "expireAuth") {
                            SystemClock.sleep(1600)
                            call("devicePolicy.session")
                            session()
                            assertEquals("policy_session_expired", result(id).getString("code"))
                        } else if (mode == "cancelAuth") {
                            SystemClock.sleep(1600)
                            ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
                            assertEquals("cancelled", result(id).getString("status"))
                        } else {
                            verify(result(id))
                            assertEquals(blocked, policies.getScreenCaptureDisabled(admin))
                            if (blocked) assertTrue(policies.getScreenCaptureDisabled(null))
                        }
                    }
                    else -> fail("unknown case")
                }
                if (mode != "enable" && mode != "disable") assertEquals(previous, policies.getScreenCaptureDisabled(admin))
                verify(result(start(envelope())))
            } finally {
                call("close")
            }
        }
    }
}
