package ac.cn.tlaic.keeco.trusted

import ac.cn.tlaic.keeco.KeecoEditors
import ac.cn.tlaic.keeco.KeecoContacts
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Instrumented evidence against the REAL QuickJS realm executing the REAL
 * closed trusted bundle (assets/keeco/trusted-identity.js): initialize →
 * owner.bootstrap → owner.current, portability (a fresh engine over the
 * same database restarts the SAME default account id), lifecycle
 * suspend/resume, close, and the deadline path (queued calls are skipped,
 * waiters resolve with host refusals — never fabricated results).
 *
 * The fixture database lives in the code-cache fixture root, isolated from
 * the daily/default app data; every test releases its host in finally.
 */
@RunWith(AndroidJUnit4::class)
class TrustedEngineInstrumentedTest {

    private fun fixture(name: String): File =
        File(
            InstrumentationRegistry.getInstrumentation().targetContext.codeCacheDir,
            "engine-fixtures/$name"
        )

    /** Isolated keystore alias for the engine's secret box (never production). */
    private val secretAliasSuffix = "engine-test"

    private class Fixture(
        val host: TrustedHost,
        val binding: KeecoSqliteBinding
    )

    /** Deletes the fixture database AND the isolated keystore slots. */
    private fun cleanup(file: File) {
        file.parentFile?.deleteRecursively()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        File(context.filesDir, "secure-storage/keeco.trusted.v1.$secretAliasSuffix")
            .deleteRecursively()
    }

    /** Opens an isolated engine over a fixture database (NOT the default one). */
    private fun open(file: File, withDeviceContext: Boolean = false): Fixture {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val bundle = context.assets.open("keeco/trusted-identity.js")
            .bufferedReader(Charsets.UTF_8).use { it.readText() }
        val dispatch = context.assets.open("keeco/trusted-dispatch.js")
            .bufferedReader(Charsets.UTF_8).use { it.readText() }
        val binding = KeecoSqliteBinding.open(file)
        val secretBox = KeecoSecretBox(KeecoKeystore.open(context, aliasSuffix = secretAliasSuffix))
        val sink = java.util.concurrent.atomic.AtomicReference<((String, String) -> Unit)?>()
        val engine = TrustedQuickJsEngine.create(bundle, dispatch, binding, secretBox,
            appContext = context.takeIf { withDeviceContext }, useCache = false) { callId, json ->
            sink.get()?.invoke(callId, json)
        }
        val host = TrustedHost.adopt(engine)
        sink.set { callId, json -> host.onRawSettlement(callId, json) }
        return Fixture(host, binding)
    }

    private fun bootstrap(host: TrustedHost): Map<*, *> {
        val settlement = host.invoke("owner.bootstrap", TrustedWire.write(mapOf("userAgent" to "keeco-test")))
            .get(60, TimeUnit.SECONDS)
        assertTrue("bootstrap failed: ${settlement.failureCode} ${settlement.failureDetail}", settlement.ok)
        return settlement.result as Map<*, *>
    }

    private fun projection(host: TrustedHost): Map<String, String> {
        val settlement = host.invoke("runtime.ui.snapshot", "null").get(60, TimeUnit.SECONDS)
        assertTrue("projection failed: ${settlement.failureCode}", settlement.ok)
        val rows = (settlement.result as Map<*, *>)["bindings"] as List<*>
        val generations = linkedMapOf<String, String>()
        for (value in rows) {
            val row = value as Map<*, *>
            val key = row["pluginKey"] as String
            assertEquals("duplicate plugin: $key", null, generations[key])
            assertEquals("inactive plugin: $key", true, row["active"])
            val generation = row["generation"] as String
            assertTrue("missing generation: $key", generation.isNotEmpty())
            generations[key] = generation
        }
        assertEquals(setOf("keeco.memory", "keeco.meeting"), generations.keys)
        return generations
    }

    @Test
    fun feishuRefusesUnboundCalendarAndTaskReads() {
        val file = fixture("feishu-unbound/owner.sqlite")
        cleanup(file)
        try {
            val fixture = open(file, withDeviceContext = true)
            try {
                fixture.host.initialize().get(60, TimeUnit.SECONDS)
                bootstrap(fixture.host)
                fun request(payload: Map<String, String>): Map<*, *> {
                    val reply = fixture.host.invoke("feishu.personal", TrustedWire.write(payload))
                        .get(60, TimeUnit.SECONDS)
                    assertTrue("Feishu bridge refused: ${reply.failureCode}", reply.ok)
                    return reply.result as Map<*, *>
                }
                val status = mapOf("action" to "status")
                assertEquals("idle", request(status)["phase"])
                val handle = mapOf("id" to "019aa1b2-c3d4-7e5f-8a9b-0123456789ab")
                val window = mapOf("calendarId" to "main", "from" to "2026-12-01T00:00:00Z", "to" to "2026-12-02T00:00:00Z")
                for (action in listOf("calendars", "events", "tasks")) {
                    val payload = handle + ("action" to action)
                    val result = request(if (action == "events") payload + window else payload)
                    assertEquals("error", result["phase"])
                    assertEquals("changed", result["reason"])
                }
                assertEquals("idle", request(status)["phase"])
            } finally {
                fixture.host.close().get(60, TimeUnit.SECONDS)
            }
        } finally {
            cleanup(file)
        }
    }

    @Test
    fun deviceCapabilitiesUseTheTrustedOwnerAndRefuseInvalidRequests() {
        val file = fixture("device-capabilities/owner.sqlite")
        cleanup(file)
        val fixture = open(file, withDeviceContext = true)
        try {
            fixture.host.initialize().get(60, TimeUnit.SECONDS)
            bootstrap(fixture.host)
            val description = fixture.host.invoke("device.describe", "{}").get(30, TimeUnit.SECONDS)
            assertTrue(description.ok)
            val actions = (description.result as Map<*, *>)["actions"] as List<*>
            for (action in listOf("media.pick", "file.pick", "file.export", "calendar.list")) assertTrue(action, actions.contains(action))
            val app = InstrumentationRegistry.getInstrumentation().targetContext
            assertEquals(KeecoEditors.resolve(app, KeecoContacts.picker()) != null, "contact.pick" in actions)
            assertEquals(KeecoEditors.resolve(app, KeecoEditors.calendar()) != null, "calendar.create" in actions)
            assertEquals(KeecoEditors.resolve(app, KeecoEditors.sms()) != null, "sms.compose" in actions)
            assertFalse(actions.contains("alarm.set"))
            val refused = fixture.host.invoke("device.start", TrustedWire.write(mapOf("action" to "browser.open", "input" to mapOf("url" to "file:///private/secret")))).get(30, TimeUnit.SECONDS)
            assertTrue(refused.ok)
            assertEquals(false, (refused.result as Map<*, *>)["ok"])
            val calendar = fixture.host.invoke("device.start", TrustedWire.write(mapOf("action" to "calendar.list", "input" to mapOf("startAt" to "2026-10-28T00:00:00Z", "endAt" to "2026-12-28T00:00:00Z")))).get(30, TimeUnit.SECONDS)
            assertEquals(false, (calendar.result as Map<*, *>)["ok"])
            for (action in listOf("calendar.read", "contacts.read", "status.read", "location.read", "notification.schedule", "sms.read", "calls.read", "systemNotifications.read", "settings.read", "settings.set", "settings.open")) assertTrue(action, actions.contains(action))
            // A read crosses the packaged trusted bundle to the native facility and is validated on the way back.
            androidx.test.core.app.ActivityScenario.launch(ac.cn.tlaic.keeco.MainActivity::class.java).use { scenario ->
                val deadline = android.os.SystemClock.elapsedRealtime() + 30000
                while ((scenario.state != androidx.lifecycle.Lifecycle.State.RESUMED ||
                    TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY) &&
                    android.os.SystemClock.elapsedRealtime() < deadline) android.os.SystemClock.sleep(100)
                assertEquals(TrustedHostHolder.Readiness.READY, TrustedHostHolder.currentReadiness())
                fun read(action: String, input: Map<String, Any>): Map<*, *> {
                    val started = fixture.host.invoke("device.start", TrustedWire.write(mapOf("action" to action, "input" to input))).get(30, TimeUnit.SECONDS)
                    assertTrue("$action refused: ${started.failureCode} ${started.failureDetail}", started.ok)
                    val id = (started.result as Map<*, *>)["id"] as? String ?: error(started.result.toString())
                    var status: Map<*, *>
                    do {
                        android.os.SystemClock.sleep(200)
                        status = fixture.host.invoke("device.poll", TrustedWire.write(mapOf("id" to id))).get(30, TimeUnit.SECONDS).result as Map<*, *>
                    } while (status["status"] == "pending" && android.os.SystemClock.elapsedRealtime() < deadline)
                    assertEquals(status.toString(), "completed", status["status"])
                    return status["data"] as Map<*, *>
                }
                assertTrue((read("status.read", emptyMap())["system"] as String).startsWith("Android "))
                val settings = read("settings.read", mapOf("keys" to listOf("display.brightness", "sound.ringer-mode", "network.wifi")))["settings"] as List<*>
                assertEquals(listOf("display.brightness", "sound.ringer-mode", "network.wifi"), settings.map { (it as Map<*, *>)["key"] })
            }
        } finally {
            fixture.host.close().get(60, TimeUnit.SECONDS)
            cleanup(file)
        }
    }

    @Test
    fun initializeBootstrapCurrentRoundTrip() {
        val file = fixture("identity.sqlite")
        try {
            val fixture = open(file)
            try {
                fixture.host.initialize().get(60, TimeUnit.SECONDS)
                val account = bootstrap(fixture.host)
                assertNotNull(account["accountId"])
                assertTrue((account["accountId"] as String).isNotEmpty())
                val current = fixture.host.invoke("owner.current", "null")
                    .get(60, TimeUnit.SECONDS)
                assertTrue(current.ok)
                assertEquals(account["accountId"], (current.result as Map<*, *>)["accountId"])
                // State: a real engine state string, not a Kotlin invention.
                // Read through the HOST's serialized queue — a direct
                // engine.state() eval interleaving with a queued invoke
                // could consume its pending-value payload slot.
                assertTrue(
                    fixture.host.engineState().get(60, TimeUnit.SECONDS).isNotEmpty()
                )
            } finally {
                fixture.host.close().get(60, TimeUnit.SECONDS)
            }
        } finally {
            cleanup(file)
        }
    }

    @Test
    fun restartOverTheSameDatabaseKeepsTheSameDefaultAccount() {
        val file = fixture("portable.sqlite")
        try {
            val first = open(file)
            val firstAccount: Map<*, *>
            val firstProjection: Map<String, String>
            try {
                first.host.initialize().get(60, TimeUnit.SECONDS)
                val denied = first.host.invoke("runtime.ui.snapshot", "null").get(60, TimeUnit.SECONDS)
                assertTrue("projection requires an authenticated account", !denied.ok)
                firstAccount = bootstrap(first.host)
                firstProjection = projection(first.host)
                assertEquals(firstProjection, projection(first.host))
            } finally {
                first.host.close().get(60, TimeUnit.SECONDS)
            }
            // A truthful close released the raw binding with the engine.
            assertTrue(first.binding.isClosed)
            // A FRESH engine over the SAME file must bootstrap the SAME id —
            // the bundle's portability contract, not a native identity store.
            val second = open(file)
            try {
                second.host.initialize().get(60, TimeUnit.SECONDS)
                val secondAccount = bootstrap(second.host)
                assertEquals(firstAccount["accountId"], secondAccount["accountId"])
                val secondProjection = projection(second.host)
                assertEquals(secondProjection, projection(second.host))
                for ((key, generation) in firstProjection) {
                    assertTrue("reopened plugin needs a new generation: $key", generation != secondProjection[key])
                }
            } finally {
                second.host.close().get(60, TimeUnit.SECONDS)
            }
        } finally {
            cleanup(file)
        }
    }

    @Test
    fun deadlineElapsedWhileQueuedSkipsTheCallTruthfully() {
        val file = fixture("deadline.sqlite")
        try {
            val fixture = open(file)
            try {
                fixture.host.initialize().get(60, TimeUnit.SECONDS)
                // An impossible deadline: the call is refused by the host
                // deadline path with a fixed refusal detail, never a
                // fabricated entry result.
                val settlement = fixture.host.invoke(
                    "owner.bootstrap",
                    TrustedWire.write(mapOf("userAgent" to "keeco-test")),
                    deadlineMs = 1L
                ).get(60, TimeUnit.SECONDS)
                assertTrue(!settlement.ok)
                assertEquals("trusted_entry_failed", settlement.failureCode)
                assertNotNull(settlement.failureDetail)
            } finally {
                fixture.host.close().get(60, TimeUnit.SECONDS)
            }
        } finally {
            cleanup(file)
        }
    }

    @Test
    fun suspendResumeAndCloseAreRealLifecycleOps() {
        val file = fixture("lifecycle.sqlite")
        try {
            val fixture = open(file)
            try {
                fixture.host.initialize().get(60, TimeUnit.SECONDS)
                bootstrap(fixture.host)
                fixture.host.suspendHost().get(60, TimeUnit.SECONDS)
                // Suspended admission refuses new entry work honestly.
                val suspended = fixture.host.invoke("owner.current", "null").get(60, TimeUnit.SECONDS)
                assertTrue(!suspended.ok)
                assertEquals("trusted_admission_suspended", suspended.failureCode)
                fixture.host.resumeHost { false }.get(60, TimeUnit.SECONDS)
                assertTrue(fixture.host.isSuspended)
                assertEquals("suspended", fixture.host.engineState().get(60, TimeUnit.SECONDS))
                fixture.host.resumeHost().get(60, TimeUnit.SECONDS)
                val resumed = fixture.host.invoke("owner.current", "null").get(60, TimeUnit.SECONDS)
                assertTrue(resumed.ok)
            } finally {
                fixture.host.close().get(60, TimeUnit.SECONDS)
            }
            // After close, the raw binding is really released.
            val reopened = open(file)
            try {
                reopened.host.initialize().get(60, TimeUnit.SECONDS)
                bootstrap(reopened.host)
            } finally {
                reopened.host.close().get(60, TimeUnit.SECONDS)
            }
        } finally {
            cleanup(file)
        }
    }

    @Test
    fun badPayloadsAreRefusedTyped() {
        val file = fixture("payload.sqlite")
        try {
            val fixture = open(file)
            try {
                fixture.host.initialize().get(60, TimeUnit.SECONDS)
                val settlement = fixture.host.invoke(
                    "owner.bootstrap",
                    TrustedWire.write(mapOf("userAgent" to 42))
                ).get(60, TimeUnit.SECONDS)
                assertTrue(!settlement.ok)
                assertEquals("trusted_payload_invalid", settlement.failureCode)
            } finally {
                fixture.host.close().get(60, TimeUnit.SECONDS)
            }
        } finally {
            cleanup(file)
        }
    }
}
