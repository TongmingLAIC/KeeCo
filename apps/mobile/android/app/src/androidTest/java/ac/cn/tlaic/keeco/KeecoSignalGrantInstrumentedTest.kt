package ac.cn.tlaic.keeco

import android.os.Build
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Run twice in different processes on the disposable AOSP fixture with the same three grants. */
@RunWith(AndroidJUnit4::class)
class KeecoSignalGrantInstrumentedTest {
    @Test fun grantsAreProcessLocalAndListenerRequiresFreshAuthorization() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val args = InstrumentationRegistry.getArguments()
        val stage = args.getString("grantStage")
        assumeTrue(context.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64")
        assumeTrue(args.getString("isolatedDevice") == "1" && stage in setOf("before", "after", "denied"))
        val marker = File(context.cacheDir, "isolated-signal-grants.json")
        val native = KeecoDeviceFacilities(context)
        fun grants() = JSONObject(native.call("describe", "{}")).getJSONObject("value").getJSONObject("signalGrants")
        fun await(label: String, check: () -> Boolean) {
            val end = SystemClock.elapsedRealtime() + 15_000
            do {
                if (check()) return
                SystemClock.sleep(100)
            } while (SystemClock.elapsedRealtime() < end)
            error(label)
        }
        fun publish(suffix: String) {
            val tag = "isolated-signal-" + suffix
            android.os.ParcelFileDescriptor.AutoCloseInputStream(
                instrumentation.uiAutomation.executeShellCommand("cmd notification post -t KeeCoTest $tag synthetic")
            ).use { it.readBytes() }
            await("shell notification") {
                KeecoNotificationListener.connect(context).activeNotifications.any { it.tag == tag }
            }
            SystemClock.sleep(300)
        }
        val request = JSONObject().put("notifications", JSONObject().put("apps", JSONArray().put("com.android.shell")))
        val envelope = JSONObject().put("accountScope", "isolated-synthetic").put("expiresAt", System.currentTimeMillis() + 60_000)
            .put("input", request)
        val issuer = Any()
        fun pull() = KeecoNotificationListener.pull(context, KeecoNotificationListener.begin(context, issuer, envelope))
        try {
            if (stage == "denied") {
                assertEquals(0, grants().length())
                return
            }
            await("listener connected") { grants().has("notifications") }
            val original = grants()
            assertEquals(setOf("notifications", "sms", "calls"), original.keys().asSequence().toSet())
            if (stage == "before") {
                native.call("signals.clear", "{}")
                for (key in original.keys()) assertEquals(original.getString(key), grants().getString(key))
                marker.writeText(original.put("process", android.os.Process.myPid()).toString())
                assertEquals(0, pull().length())
                publish("before-process-death")
            } else {
                val prior = JSONObject(marker.readText())
                assertNotEquals(prior.getInt("process"), android.os.Process.myPid())
                for (key in original.keys()) assertNotEquals(prior.getString(key), original.getString(key))
                publish("before-pull")
                assertEquals(0, pull().length())
                publish("after-pull")
                assertEquals(1, pull().length())
                publish("before-unbind")
                val old = KeecoNotificationListener.begin(context, issuer, envelope)
                KeecoNotificationListener.connect(context).requestUnbind()
                await("listener rebound") {
                    val now = grants().optString("notifications")
                    now.isNotBlank() && now != original.getString("notifications")
                }
                assertTrue(KeecoNotificationListener.granted(context))
                for (key in listOf("sms", "calls")) assertEquals(original.getString(key), grants().getString(key))
                publish("before-recheck")
                assertEquals(0, KeecoNotificationListener.pull(context, old).length())
                assertEquals(0, pull().length())
                publish("after-recheck")
                assertEquals(1, pull().length())
                KeecoNotificationListener.close(issuer)
                publish("after-close")
                assertEquals(0, pull().length())
            }
        } finally {
            if (stage == "after") {
                marker.delete()
                KeecoNotificationListener.close(issuer)
                val listener = KeecoNotificationListener.connect(context)
                listener.activeNotifications.filter {
                    it.packageName == "com.android.shell" && it.tag?.startsWith("isolated-signal-") == true
                }.forEach { listener.cancelNotification(it.key) }
            }
            native.call("close", "{}")
        }
    }
}
