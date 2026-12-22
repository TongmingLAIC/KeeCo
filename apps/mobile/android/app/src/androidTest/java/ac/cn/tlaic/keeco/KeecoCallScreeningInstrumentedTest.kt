package ac.cn.tlaic.keeco

import android.app.role.RoleManager
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File

/** Runs only on a disposable AOSP phone. The optional radio fixture is driven by the emulator console. */
class KeecoCallScreeningInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation
    private val options = InstrumentationRegistry.getArguments()
    private lateinit var activity: ActivityScenario<MainActivity>
    private lateinit var native: KeecoDeviceFacilities
    private val owner = "screening-fixture"

    @Before fun start() {
        assumeTrue(options.getString("isolatedDevice") == "1" && options.getString("isolatedScreening") == "1")
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34)
        // This test seeds the service while the UI is stopped. A separate MainActivity would
        // authenticate its own account and legitimately revoke the fixture's synthetic session.
        if (options.getString("gsmFixture") != null) return
        activity = ActivityScenario.launch(MainActivity::class.java)
        native = KeecoDeviceFacilities(app)
        assertTrue(call("describe").getJSONObject("value").getBoolean("screeningSession"))
        bind(owner)
    }

    @After fun cleanup() {
        if (::native.isInitialized) {
            call("screening.session")
            call("close")
        }
        if (::activity.isInitialized) activity.close()
    }

    private fun call(method: String, body: JSONObject = JSONObject()): JSONObject {
        val reply = JSONObject(native.call(method, body.toString()))
        assertFalse("$method $reply", reply.has("error"))
        return reply
    }

    private fun bind(account: String, ttl: Long = 600000L) {
        call("screening.session", JSONObject().put("accountScope", account).put("expiresAt", System.currentTimeMillis() + ttl))
    }

    private fun start(action: String, input: JSONObject = JSONObject(), actor: String = owner): JSONObject {
        val request = JSONObject().put("accountScope", actor).put("action", "screening.$action").put("input", input)
        return JSONObject().put("id", call("start", request).getInt("value"))
    }

    private fun waitFor(label: String, matches: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + 12000
        while (!matches()) {
            if (SystemClock.elapsedRealtime() > until) fail(label)
            SystemClock.sleep(90)
        }
    }

    private fun result(id: JSONObject, release: Boolean = true): JSONObject {
        var value = JSONObject()
        waitFor("native response") {
            value = call("poll", id).getJSONObject("value")
            value.getString("status") != "pending"
        }
        if (release) call("release", id)
        return value
    }

    private fun data(id: JSONObject): JSONObject {
        val value = result(id)
        assertEquals(value.toString(), "completed", value.getString("status"))
        return value.getJSONObject("data")
    }

    private fun click(label: String, button: Boolean = false) {
        waitFor("button: $label") {
            val item = ui.rootInActiveWindow?.findAccessibilityNodeInfosByText(label)?.firstOrNull {
                it.text.toString().equals(label, ignoreCase = true) && (!button || it.isClickable)
            }
            generateSequence(item) { it.parent }.firstOrNull { it.isClickable }
                ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
        SystemClock.sleep(350)
    }

    private fun role() {
        if (!data(start("status")).getBoolean("held")) {
            val request = start("request")
            click(app.applicationInfo.loadLabel(app.packageManager).toString())
            click("Set as default")
            assertTrue(data(request).getBoolean("held"))
            SystemClock.sleep(450)
        }
        assertTrue(app.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_CALL_SCREENING))
        assertFalse(call("describe").getJSONObject("value").has("communicationSignalsPaused"))
    }

    private fun rule(number: String, action: String) =
        JSONObject().put("number", number).put("decision", action).put("label", "离线来电测试")

    private fun save(value: JSONObject): JSONObject {
        val request = start("save", value)
        click("保存来电规则", button = true)
        return data(request).getJSONArray("rules").getJSONObject(0)
    }

    @Test fun createEditRemoveAndStaleConfirmation() {
        role()
        val input = rule("2025550140", "allow")
        val cancelled = start("save", input)
        click("取消", button = true)
        assertEquals("cancelled", result(cancelled).getString("status"))
        assertEquals(0, data(start("status")).getJSONArray("rules").length())
        val initial = save(input)
        val ref = initial.getString("ref")
        assertEquals("screening_conflict", result(start("save", input)).getString("code"))
        val changed = save(rule("2025550140", "silence").put("ref", ref))
        assertNotEquals(ref, changed.getString("ref"))
        assertEquals("screening_conflict", result(start("remove", JSONObject().put("ref", ref))).getString("code"))
        val delete = start("remove", JSONObject().put("ref", changed.getString("ref")))
        click("删除来电规则", button = true)
        assertEquals(0, data(delete).getJSONArray("rules").length())
        val unconfirmed = start("save", input)
        waitFor("review") { ui.rootInActiveWindow?.findAccessibilityNodeInfosByText("2025550140")?.isNotEmpty() == true }
        bind("other")
        click("保存来电规则", button = true)
        assertEquals("screening_session_expired", result(unconfirmed).getString("code"))
    }

    @Test fun encryptionAndLocalAuthoritySurviveOnlyAnActiveAccount() {
        role()
        val rule = save(rule("2025550140", "reject"))
        val encrypted = File(app.noBackupFilesDir, "keeco-screening").readText()
        assertFalse(encrypted.contains("2025550140"))
        assertFalse(encrypted.contains("离线来电测试"))
        assertFalse(encrypted.contains(owner))
        val id = start("status")
        assertTrue(result(id, release = false).getJSONObject("data").getBoolean("held"))
        bind("other")
        assertEquals("screening_session_expired", result(id).getString("code"))
        assertEquals("screening_session_expired", result(start("status")).getString("code"))
        assertEquals(0, data(start("status", actor = "other")).getJSONArray("rules").length())
        bind(owner)
        assertEquals(0, data(start("status")).getJSONArray("rules").length())
        assertEquals("screening_conflict", result(start("remove", JSONObject().put("ref", rule.getString("ref")))).getString("code"))
    }

    @Test fun failOpenAndRetainNoUnmatchedNumbers() {
        role()
        val saved = save(rule("2025550142", "reject"))
        for (invalid in listOf("911", "+12025550142", "2025550143", "", "2025550142;2")) {
            KeecoCallScreening.screen(app, invalid) { error("Unexpected match") }
        }
        assertEquals("screening_unavailable", result(start("save", rule("911", "silence"))).getString("code"))
        val number = saved.getString("number")
        KeecoCallScreening.screen(app, number) { false }
        assertEquals(0, data(start("status")).getJSONArray("recent").length())
        KeecoCallScreening.screen(app, number) { action -> assertEquals("reject", action); true }
        val hit = data(start("status")).getJSONArray("recent").getJSONObject(0)
        assertEquals(setOf("ref", "at", "decision"), hit.keys().asSequence().toSet())
        assertEquals(saved.getString("ref"), hit.getString("ref"))
        bind(owner, 120)
        SystemClock.sleep(220)
        KeecoCallScreening.screen(app, number) { error("expired") }
        bind(owner)
        assertEquals(0, data(start("status")).getJSONArray("rules").length())
    }

    @Test fun encryptedCapacityPreservesAllLabelsAndReferences() {
        val rules = List(100) { index ->
            KeecoScreeningRule("rule-$index-abcdef", "20255501" + index.toString().padStart(2, '0'),
                "测".repeat(32), "allow")
        }
        val state = KeecoCallScreeningStore.State(KeecoJobLedger.digest(owner.toByteArray()),
            System.currentTimeMillis() - 1000L, KeecoCallScreeningRules(rules))
        val store = KeecoCallScreeningStore(app)
        store.write(state)
        assertEquals(state, store.read())
        KeecoCallScreening.screen(app, rules.first().number) { error("expired persisted rules") }
        assertNull(store.read())
    }

    @Test fun radioFixture() {
        val phase = options.getString("gsmFixture")
        assumeTrue(phase == "prepare" || phase == "verify")
        assertTrue(app.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_CALL_SCREENING))
        val store = KeecoCallScreeningStore(app)
        val account = KeecoJobLedger.digest(owner.toByteArray())
        if (phase == "prepare") {
            val rules = listOf("allow", "silence", "reject").mapIndexed { i, decision ->
                KeecoScreeningRule("rule-fixture-$i", "202555014$i", "离线来电测试", decision)
            }
            val state = KeecoCallScreeningStore.State(account, System.currentTimeMillis() + 600000L,
                KeecoCallScreeningRules(rules))
            store.write(state)
            assertEquals(state, store.read())
        } else {
            try {
                val state = requireNotNull(store.read())
                assertEquals(account, state.owner)
                assertEquals(listOf("reject", "silence", "allow"), state.data.recent.map { it.decision })
                assertEquals(listOf("rule-fixture-2", "rule-fixture-1", "rule-fixture-0"), state.data.recent.map { it.ref })
            } finally {
                store.erase()
            }
        }
    }
}
