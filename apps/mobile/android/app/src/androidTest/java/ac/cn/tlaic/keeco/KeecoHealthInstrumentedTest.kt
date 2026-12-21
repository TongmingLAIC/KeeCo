package ac.cn.tlaic.keeco

import android.net.ConnectivityManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.inspector.WindowInspector
import android.widget.Button
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Only after a separate test APK has seeded the named disposable Android emulator. */
class KeecoHealthInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val native = KeecoDeviceFacilities(app)
    private val base get() = requireNotNull(args.getString("baseMs")).toLong()

    private fun isolated(work: (ActivityScenario<MainActivity>) -> Unit) {
        assumeTrue(args.getString("isolatedHealth") == "1" && app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT == 36 &&
            app.getSystemService(ConnectivityManager::class.java).activeNetwork == null)
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                assertTrue(KeecoSystemTask.available(app).containsAll(listOf("health.steps", "health.summary")))
                work(it)
            } finally { native.call("close", "{}") }
        }
    }

    private fun start(input: JSONObject, action: String = "health.steps"): String {
        val envelope = JSONObject().put("approved", true).put("action", action).put("input", input)
        val result = JSONObject(native.call("start", envelope.toString()))
        assertFalse(result.toString(), result.has("error"))
        return JSONObject().put("id", result.getInt("value")).toString()
    }

    private fun receipt(id: String, release: Boolean = true): JSONObject {
        val deadline = SystemClock.elapsedRealtime() + if (args.getString("interactive") == "1") 90000 else 5500
        do {
            val result = JSONObject(native.call("poll", id)).getJSONObject("value")
            if (result.getString("status") != "pending") {
                if (release) native.call("release", id)
                instrumentation.waitForIdleSync()
                return result
            }
            SystemClock.sleep(80)
        } while (SystemClock.elapsedRealtime() < deadline)
        error("no receipt")
    }

    private fun decide(allow: Boolean = true, after: () -> Unit = {}) {
        val deadline = SystemClock.elapsedRealtime() + 6000
        var clicked = false
        do {
            instrumentation.runOnMainSync {
                val button = WindowInspector.getGlobalWindowViews().firstNotNullOfOrNull {
                    it.findViewById<Button>(if (allow) android.R.id.button1 else android.R.id.button2)?.takeIf { b ->
                        b.isShown && b.width > 0 && b.text.toString() == if (allow) "允许本次查询" else "取消"
                    }
                }
                if (button != null) { clicked = button.performClick(); after() }
            }
            if (!clicked) SystemClock.sleep(60)
        } while (!clicked && SystemClock.elapsedRealtime() < deadline)
        assertTrue("expected native review", clicked)
    }

    private fun interval(from: Long = 0, until: Long = 3600000) =
        JSONObject().put("startMs", base + from).put("endMs", base + until)

    private fun read(kind: String, unit: String, expected: Number?, input: JSONObject = interval(), sources: Boolean = true) {
        if (sources) input.put("includeSources", true)
        if (kind != "steps") input.put("kind", kind)
        val id = start(input, if (kind == "steps") "health.steps" else "health.summary")
        decide()
        val result = receipt(id)
        assertEquals(result.toString(), "completed", result.getString("status"))
        val data = result.getJSONObject("data")
        assertEquals(unit, data.getString("unit"))
        assertTrue(data.keys().asSequence().all { it in setOf("unit", "value", "count", "sources", "sourcesTruncated") })
        if (kind == "steps") assertFalse(data.has("count"))
        else assertEquals(when { expected == null -> 0; kind in setOf("heartRate","weight") -> 2; else -> 1 }, data.getInt("count"))
        if (expected != null) assertEquals(expected.toDouble(), data.getDouble("value"), 0.0001)
        else assertFalse(data.has("value"))
        if (sources && expected != null) {
            if (data.has("sources")) {
                assertEquals(1, data.getJSONArray("sources").length())
                assertEquals(app.packageName + ".test", data.getJSONArray("sources").getString(0))
            } else assertTrue(kind == "steps" && data.optBoolean("sourcesTruncated"))
        } else assertFalse(data.has("sources") || data.has("sourcesTruncated"))
        instrumentation.sendStatus(0, Bundle().apply { putString("stream", "\n$kind $data\n") })
    }

    @Test fun stepTotalsKeepZeroDistinctFromNoDataAndReadAllSummaryTypes() = isolated {
        read("steps", "steps", 342)
        read("steps", "steps", 112, interval(60000, 120000))
        read("steps", "steps", 0, interval(0, 60000))
        read("steps", "steps", null, interval(-300000, -5000))
        read("steps", "steps", 342, sources = false)
        read("heartRate", "bpm", 75)
        read("weight", "kg", 73)
        read("sleep", "minutes", 15)
        read("workout", "minutes", 10)
        read("workout", "minutes", null, interval(-300000, -5000))
        read("weight", "kg", 73, sources = false)
    }

    @Test fun pendingResultsAreDiscardedIfTheActivityIsInBackground() = isolated { scenario ->
        assumeTrue(app.checkSelfPermission("android.permission.health.READ_STEPS") == 0)
        val id = start(interval())
        decide()
        assertEquals("completed", receipt(id, release = false).getString("status"))
        scenario.moveToState(Lifecycle.State.CREATED)
        val result = receipt(id, release = false)
        assertEquals("foreground_required", result.getString("code"))
        assertFalse(result.has("data"))
        scenario.moveToState(Lifecycle.State.RESUMED)
        assertEquals("failed", receipt(id).getString("status"))
    }

    @Test fun reviewCannotBeSkippedAndReleasedQueriesCannotBeCollected() = isolated {
        for (invalid in listOf(interval(0, 0), interval(0, 604800001), interval().put("kind", "steps"),
            interval().put("includeSources", false), interval().put("startMs", base + 0.125))) {
            assertEquals("failed", receipt(start(invalid)).getString("status"))
        }
        for (time in listOf(interval(0, 1), interval(0, 604800000))) {
            val id = start(time.put("onDeviceOnly", true))
            decide(false)
            assertEquals("cancelled", receipt(id).getString("status"))
        }
        val summary = start(interval().put("kind", "weight"), "health.summary")
        decide(false)
        assertEquals("cancelled", receipt(summary).getString("status"))
        if (app.checkSelfPermission("android.permission.health.READ_STEPS") == 0) {
            val id = start(interval())
            decide { native.call("release", id) }
            instrumentation.waitForIdleSync()
            assertTrue(JSONObject(native.call("poll", id)).has("error"))
        }
    }
}
