package ac.cn.tlaic.keeco

import android.app.NotificationManager
import android.content.ComponentName
import android.graphics.Bitmap
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.ConnectivityManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.View
import android.view.inspector.WindowInspector
import android.widget.Button
import android.widget.RadioButton
import android.view.ViewGroup
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** Exercise real Android media routing on a disposable offline emulator without playing audio. */
class KeecoMediaControlInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val native = KeecoDeviceFacilities(app)
    private val handler = Handler(Looper.getMainLooper())
    private val listener = ComponentName(app, KeecoNotificationListener::class.java)
    private val actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
        PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS
    private val received = CopyOnWriteArrayList<String>()
    private val fixtures = mutableListOf<MediaSession>()
    @Volatile private var respond: (String) -> Unit = {}

    private fun waitFor(label: String, ready: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 10000
        while (!ready()) {
            if (SystemClock.elapsedRealtime() >= deadline) fail(label)
            SystemClock.sleep(40)
        }
    }

    private fun allowed() = app.getSystemService(NotificationManager::class.java).isNotificationListenerAccessGranted(listener)
    private fun shell(command: String) = ParcelFileDescriptor.AutoCloseInputStream(
        instrumentation.uiAutomation.executeShellCommand(command)).bufferedReader().use { it.readText().trim() }

    private fun access(granted: Boolean) {
        val operation = if (granted) "allow_listener" else "disallow_listener"
        shell("cmd notification $operation ${listener.flattenToString()}")
        waitFor("notification listener state") { allowed() == granted }
    }

    private fun MediaSession.publish(state: Int, item: Long = 42, supported: Long = actions) {
        setPlaybackState(PlaybackState.Builder().setActions(supported).setActiveQueueItemId(item)
            .setState(state, 0, if (state == PlaybackState.STATE_PLAYING) 1f else 0f).build())
    }

    private fun fixture(state: Int = PlaybackState.STATE_PAUSED): MediaSession {
        val player = MediaSession(app, "local-playback-fixture")
        fixtures.add(player)
        player.setCallback(object : MediaSession.Callback() {
            private fun action(name: String) { received.add(name); respond(name) }
            override fun onPlay() = action("play")
            override fun onPause() = action("pause")
            override fun onSkipToNext() = action("next")
            override fun onSkipToPrevious() = action("previous")
        }, handler)
        player.publish(state)
        player.isActive = true
        return player
    }

    private fun request(command: String?): JSONObject {
        val input = JSONObject()
        if (command != null) input.put("command", command).put("packageName", app.packageName)
        val envelope = JSONObject().put("input", input).put("approved", true)
            .put("action", if (command == null) "mediaSessions.read" else "media.control")
        val result = JSONObject(native.call("start", envelope.toString()))
        assertFalse(result.toString(), result.has("error"))
        return JSONObject().put("id", result.getInt("value"))
    }

    private fun receipt(id: JSONObject): JSONObject {
        var result = JSONObject()
        waitFor("native receipt") {
            result = JSONObject(native.call("poll", id.toString())).getJSONObject("value")
            result.optString("status") != "pending"
        }
        native.call("release", id.toString())
        instrumentation.waitForIdleSync()
        return result
    }

    private fun reviewButton(command: String, approve: Boolean = true): Pair<JSONObject, Button> {
        val id = request(command)
        var button: Button? = null
        waitFor("native confirmation") {
            instrumentation.runOnMainSync {
                button = WindowInspector.getGlobalWindowViews().firstNotNullOfOrNull {
                    it.findViewById<Button>(if (approve) android.R.id.button1 else android.R.id.button2)?.takeIf { b ->
                        b.isShown && b.width > 0 && b.text.toString() == if (approve) "发送指令" else "取消"
                    }
                }
            }
            button != null
        }
        if (!approve && args.getString("mediaPreview") == "1") {
            SystemClock.sleep(500)
            val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
            app.openFileOutput("media-review.png", 0).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            bitmap.recycle()
        }
        return id to checkNotNull(button)
    }

    private fun choose(button: Button) {
        instrumentation.runOnMainSync {
            assertFalse(button.isEnabled)
            val rows = mutableListOf<RadioButton>()
            fun collect(item: View) {
                if (item is RadioButton) rows.add(item)
                if (item is ViewGroup) for (index in 0 until item.childCount) collect(item.getChildAt(index))
            }
            collect(button.rootView)
            assertEquals(2, rows.size)
            val paused = rows.single { it.text.contains("已暂停") }
            paused.performClick()
            assertTrue(button.isEnabled)
        }
    }

    private fun review(command: String, approve: Boolean = true, before: () -> Unit = {}): JSONObject {
        val (id, button) = reviewButton(command, approve)
        before()
        instrumentation.runOnMainSync { assertTrue(button.performClick()) }
        return receipt(id)
    }

    private fun release(id: JSONObject): String {
        val status = JSONObject(native.call("release", id.toString())).getString("value")
        instrumentation.waitForIdleSync()
        assertTrue(JSONObject(native.call("poll", id.toString())).has("error"))
        return status
    }

    private fun verify(command: String, outcome: String, state: String) {
        val index = received.size
        val result = review(command)
        assertEquals(result.toString(), "completed", result.getString("status"))
        val data = result.getJSONObject("data")
        assertEquals(outcome, data.getString("outcome"))
        assertEquals(state, data.getString("state"))
        if (outcome == "confirmed" && command in setOf("next", "previous")) {
            assertTrue(data.getBoolean("trackChanged"))
            assertEquals(3, data.length())
        } else assertEquals(2, data.length())
        assertEquals(listOf(command), received.drop(index))
        instrumentation.sendStatus(0, Bundle().apply { putString("stream", "\n$command $data\n") })
    }

    @Test fun samePlayerOnlyAndCommandsAreNeverRetried() {
        assumeTrue(args.getString("isolatedMedia") == "1" && app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT == 36 &&
            shell("getprop ro.kernel.qemu") == "1" &&
            app.getSystemService(ConnectivityManager::class.java).activeNetwork == null)
        assumeTrue(!allowed())
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                assertEquals("permission_denied", receipt(request("play")).optString("code"))
                assertEquals("permission_denied", receipt(request(null)).optString("code"))
                access(true)
                var player = fixture()
                val sessions = receipt(request(null)).getJSONObject("data").getJSONArray("sessions")
                val first = (0 until sessions.length()).map { sessions.getJSONObject(it) }
                    .single { it.getString("packageName") == app.packageName }
                assertEquals(2, first.length())
                assertEquals("paused", first.getString("state"))
                // The opt-in visual run leaves time to navigate the WebView to the plugin detail page.
                args.getString("mediaPreviewDelayMs")?.toLongOrNull()?.let { SystemClock.sleep(it.coerceIn(0, 75000)) }
                player.publish(PlaybackState.STATE_PLAYING)
                assertEquals("cancelled", review("pause", false).optString("status"))
                val (abandoned, discarded) = reviewButton("pause")
                assertEquals("pending", release(abandoned))
                instrumentation.runOnMainSync { discarded.performClick() }
                val other = fixture()
                assertEquals("cancelled", review("play", false).optString("status"))
                val (selected, use) = reviewButton("play")
                choose(use)
                if (args.getString("mediaPreview") == "1") {
                    SystemClock.sleep(450)
                    val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
                    app.openFileOutput("media-choices.png", 0).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                    bitmap.recycle()
                }
                // The two sessions deliberately have different callback behavior.
                var delivered = 0
                other.setCallback(object : MediaSession.Callback() {
                    override fun onPlay() { delivered++; other.publish(PlaybackState.STATE_PLAYING) }
                }, handler)
                instrumentation.runOnMainSync { assertTrue(use.performClick()) }
                val report = receipt(selected).getJSONObject("data")
                assertEquals("confirmed", report.getString("outcome"))
                assertEquals(1, delivered)
                assertTrue(received.isEmpty())
                other.publish(PlaybackState.STATE_PAUSED)
                val (removed, rejected) = reviewButton("play")
                choose(rejected)
                other.release()
                instrumentation.runOnMainSync { assertTrue(rejected.performClick()) }
                assertEquals("media_session_unavailable", receipt(removed).optString("code"))
                assertTrue(received.isEmpty())
                instrumentation.sendStatus(0, Bundle().apply {
                    putString("stream", "\nMultiple sessions: cancelled, selected target confirmed, removed target refused.\n")
                })
                player.publish(PlaybackState.STATE_PAUSED, supported = PlaybackState.ACTION_PAUSE)
                assertEquals("media_command_unavailable", receipt(request("play")).optString("code"))
                player.publish(PlaybackState.STATE_PAUSED)
                assertEquals("media_command_unavailable", review("play") {
                    player.publish(PlaybackState.STATE_PAUSED, supported = PlaybackState.ACTION_PAUSE)
                }.optString("code"))
                player.publish(PlaybackState.STATE_PAUSED)
                assertEquals("media_session_unavailable", review("play") {
                    player.release()
                    player = fixture()
                }.optString("code"))
                assertEquals("permission_denied", review("play") { access(false) }.optString("code"))
                assertTrue(received.isEmpty())
                access(true)
                respond = { command ->
                    handler.postDelayed({
                        when (command) {
                            "play" -> player.publish(PlaybackState.STATE_PLAYING)
                            "pause" -> player.publish(PlaybackState.STATE_PAUSED)
                            "next" -> player.publish(PlaybackState.STATE_PAUSED, 43)
                            "previous" -> player.publish(PlaybackState.STATE_PAUSED, 42)
                        }
                    }, 260)
                }
                verify("play", "confirmed", "playing")
                verify("pause", "confirmed", "paused")
                verify("next", "confirmed", "paused")
                verify("previous", "confirmed", "paused")
                respond = {}
                verify("play", "submitted", "paused")
                verify("next", "submitted", "paused")
                player.publish(PlaybackState.STATE_PLAYING, MediaSession.QueueItem.UNKNOWN_ID.toLong())
                respond = { player.publish(PlaybackState.STATE_PLAYING, 27) }
                verify("previous", "submitted", "playing")
                respond = {
                    player.release()
                    player = fixture(PlaybackState.STATE_PAUSED)
                }
                verify("pause", "submitted", "unknown")
                assertEquals(8, received.size)
                respond = {}
                val (sent, play) = reviewButton("play")
                instrumentation.runOnMainSync { assertTrue(play.performClick()) }
                waitFor("transport call before release") { received.size == 9 }
                assertEquals("opened", release(sent))
                val (revoked, after) = reviewButton("play")
                instrumentation.runOnMainSync { assertTrue(after.performClick()) }
                waitFor("transport call before permission withdrawal") { received.size == 10 }
                access(false)
                val receipt = receipt(revoked).getJSONObject("data")
                assertEquals("submitted", receipt.getString("outcome"))
                assertEquals("unknown", receipt.getString("state"))
                assertEquals(10, received.size)
                instrumentation.sendStatus(0, Bundle().apply {
                    putString("stream", "\nrelease before dispatch pending, after dispatch opened; permission withdrawn after dispatch $receipt\n")
                })
            } finally {
                native.call("close", "{}")
                fixtures.forEach { it.release() }
                access(false)
            }
        }
    }
}
