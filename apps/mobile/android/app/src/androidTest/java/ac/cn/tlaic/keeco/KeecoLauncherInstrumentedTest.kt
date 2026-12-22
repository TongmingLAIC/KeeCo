package ac.cn.tlaic.keeco

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ShortcutManager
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

class KeecoLauncherInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val native = KeecoDeviceFacilities(app)

    private fun isolated(work: (ActivityScenario<MainActivity>) -> Unit) {
        assumeTrue(args.getString("isolatedLauncher") == "1" && app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT == 36 &&
            app.getSystemService(ConnectivityManager::class.java).activeNetwork == null)
        ActivityScenario.launch(MainActivity::class.java).use {
            try { work(it) } finally { native.call("close", "{}") }
        }
    }

    private fun start(action: String, input: JSONObject = JSONObject()) =
        JSONObject().put("action", action).put("input", input)

    private fun open(envelope: JSONObject): String {
        val result = JSONObject(native.call("start", envelope.toString()))
        assertFalse(result.toString(), result.has("error"))
        return JSONObject().put("id", result.getInt("value")).toString()
    }

    private fun receipt(id: String): JSONObject {
        val until = SystemClock.elapsedRealtime() + 6000
        do {
            val result = JSONObject(native.call("poll", id)).getJSONObject("value")
            if (result.getString("status") != "pending") {
                native.call("release", id)
                instrumentation.waitForIdleSync()
                return result
            }
            SystemClock.sleep(50)
        } while (SystemClock.elapsedRealtime() < until)
        error("missing receipt")
    }

    private fun confirm(approve: Boolean) {
        val until = SystemClock.elapsedRealtime() + 5000
        do {
            var pressed = false
            instrumentation.runOnMainSync {
                val button = WindowInspector.getGlobalWindowViews().firstNotNullOfOrNull {
                    it.findViewById<Button>(if (approve) android.R.id.button1 else android.R.id.button2)?.takeIf { b ->
                        b.isShown && b.width > 0 && b.text.toString() == if (approve) "请求添加" else "取消"
                    }
                }
                if (button != null) pressed = button.performClick()
            }
            if (pressed) return
            SystemClock.sleep(50)
        } while (SystemClock.elapsedRealtime() < until)
        error("missing native review")
    }

    @Test fun onlyKnownTargetsAndImmutableExplicitPendingIntents() {
        val relay = ComponentName(app, KeecoLauncherEntry::class.java)
        assertFalse(app.packageManager.getActivityInfo(relay, 0).exported)
        val destinations = KeecoDestination.entries
        assertEquals(4, destinations.map { it.pending(app) }.distinct().size)
        assertEquals(Intent.ACTION_MAIN, KeecoDestination.HOME.intent(app).action)
        for (target in destinations) {
            val tile = app.packageManager.getServiceInfo(ComponentName(app, target.tile), 0)
            assertEquals("android.permission.BIND_QUICK_SETTINGS_TILE", tile.permission)
            if (Build.VERSION.SDK_INT >= 31) assertTrue(target.pending(app).isImmutable)
            if (target == KeecoDestination.HOME) continue
            val shortcut = target.intent(app, shortcut = true)
            assertEquals(relay, shortcut.component)
            assertNull(shortcut.data)
            assertNull(shortcut.extras)
            assertNotEquals(shortcut.action, target.intent(app).action)
        }
        for (action in listOf("shortcut.pin", "tile.add", "widget.pin")) {
            assertEquals(KeecoDestination.HOME, KeecoDestination.parse(action, JSONObject()))
            for (destination in listOf("home", "PHOTO", "", "file://", "draftPhotos", "https://example.test"))
                assertTrue(runCatching { KeecoDestination.parse(action, JSONObject().put("destination", destination)) }.isFailure)
            assertTrue(runCatching { KeecoDestination.parse(action, JSONObject().put("extra", "x")) }.isFailure)
            assertTrue(runCatching {
                KeecoDestination.parse(action, JSONObject().put("destination", "file").put("approved", true))
            }.isFailure)
        }
        assertTrue(runCatching { KeecoDestination.parse("widget.pin", JSONObject().put("destination", "photo")) }.isFailure)
    }

    private fun status(): JSONObject {
        val result = receipt(open(start("launcher.status").put("personal", true).put("accountScope", "sample")))
        assertEquals("completed", result.getString("status"))
        return result.getJSONObject("data")
    }

    @Test fun statusIsPersonalAndReportsOnlyTheSystemBindings() = isolated {
        val request = start("launcher.status")
        for (invalid in listOf(request, start("launcher.status").put("personal", true),
            start("launcher.status").put("accountScope", "sample"),
            start("launcher.status").put("accountScope", "sample").put("personal", true).put("approved", true),
            start("launcher.status", JSONObject().put("action", "file")).put("personal", true).put("accountScope", "sample"))) {
            assertTrue(JSONObject(native.call("start", invalid.toString())).has("error"))
        }
        val data = status()
        assertEquals(2, data.length())
        val ids = app.getSystemService(ShortcutManager::class.java).pinnedShortcuts.filter { it.isEnabled }.map { it.id }
        val expected = listOf("home", "photo", "photos", "file").filter { "keeco-" + it in ids }
        val pinned = data.getJSONArray("pinned")
        assertEquals(expected, (0 until pinned.length()).map { pinned.getString(it) })
        val widgets = AppWidgetManager.getInstance(app).getAppWidgetIds(ComponentName(app, KeecoHomeWidget::class.java))
        assertEquals(widgets.size, data.getInt("widgets"))
        instrumentation.sendStatus(0, Bundle().apply { putString("stream", "\nlauncher.status $data\n") })
    }

    @Test fun launcherStatusWaitsForTheSameActivityToResume() = isolated { scenario ->
        val before = status().toString()
        scenario.moveToState(Lifecycle.State.STARTED)
        val id = open(start("launcher.status").put("personal", true).put("accountScope", "sample"))
        instrumentation.waitForIdleSync()
        SystemClock.sleep(3500)
        assertEquals("pending", JSONObject(native.call("poll", id)).getJSONObject("value").getString("status"))
        scenario.moveToState(Lifecycle.State.RESUMED)
        assertEquals(before, receipt(id).getJSONObject("data").toString())
    }

    @Test fun launcherStatusDoesNotRunAfterStopOrRelease() = isolated { scenario ->
        val request = start("launcher.status").put("personal", true).put("accountScope", "sample")
        scenario.moveToState(Lifecycle.State.STARTED)
        val id = open(request)
        instrumentation.waitForIdleSync()
        scenario.moveToState(Lifecycle.State.CREATED)
        assertEquals("foreground_required", receipt(id).getString("code"))
        scenario.moveToState(Lifecycle.State.STARTED)
        val abandoned = open(request)
        instrumentation.waitForIdleSync()
        native.call("release", abandoned)
        scenario.moveToState(Lifecycle.State.RESUMED)
        assertTrue(JSONObject(native.call("poll", abandoned)).has("error"))
        assertTrue(status().has("pinned"))
    }

    @Test fun realPinRequestsOnlyHandOffUntilTheSystemConfirms() = isolated {
        val action = args.getString("request")
        assumeTrue(action == "shortcut.pin" || action == "widget.pin")
        val expected = args.getString("target")
        val input = JSONObject()
        if (expected != null) input.put("destination", expected)
        val before = status()
        val id = open(start(requireNotNull(action), input))
        confirm(true)
        val result = receipt(id)
        assertEquals("opened", result.getString("status"))
        assertFalse(result.has("data"))
        val deadline = SystemClock.elapsedRealtime() + 60000
        do {
            SystemClock.sleep(250)
            if (action == "shortcut.pin") {
                val pinned = app.getSystemService(ShortcutManager::class.java).pinnedShortcuts
                if (pinned.any { it.isEnabled && it.id == "keeco-" + (expected ?: "home") }) return@isolated
            } else {
                val widget = ComponentName(app, KeecoHomeWidget::class.java)
                if (AppWidgetManager.getInstance(app).getAppWidgetIds(widget).size > before.getInt("widgets"))
                    return@isolated
            }
        } while (SystemClock.elapsedRealtime() < deadline)
        error("waiting for manual confirmation in system launcher")
    }

    @Test fun cancelledReviewsNeverChangeTheDesktop() = isolated {
        val before = status().toString()
        val supported = KeecoSystemTask.available(app)
        for (action in listOf("shortcut.pin", "widget.pin", "tile.add")) {
            if (action !in supported) continue
            for (target in KeecoDestination.entries) {
                if (action == "widget.pin" && target != KeecoDestination.HOME) continue
                val input = JSONObject()
                if (target != KeecoDestination.HOME) input.put("destination", target.key)
                val id = open(start(action, input).put("approved", true))
                confirm(false)
                assertEquals("cancelled", receipt(id).getString("status"))
            }
        }
        assertEquals(before, status().toString())
    }
}
