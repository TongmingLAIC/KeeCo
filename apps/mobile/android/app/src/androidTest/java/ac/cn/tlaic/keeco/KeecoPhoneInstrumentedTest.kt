package ac.cn.tlaic.keeco

import android.app.NotificationManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.telecom.Call
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.TextView
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File

/** The runner never places a call. Its only live fixture is injected by an isolated emulator console. */
class KeecoPhoneInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val options = InstrumentationRegistry.getArguments()
    private val app = instrumentation.targetContext
    private val synthetic = setOf("2025550140", "2025550141", "2025550142")
    private fun main(block: () -> Unit) = instrumentation.runOnMainSync(block)

    @Before fun isolated() {
        assumeTrue(options.getString("isolatedDevice") == "1" && options.getString("isolatedPhone") == "1")
        assumeTrue(Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34 &&
            app.packageName == "ac.cn.tlaic.keeco.acceptance")
    }

    private fun waitFor(label: String, until: () -> Boolean) {
        val limit = SystemClock.elapsedRealtime() + 22000
        while (true) {
            var done = false
            main { done = until() }
            if (done) return
            if (SystemClock.elapsedRealtime() > limit) fail("Missing: $label")
            SystemClock.sleep(90)
        }
    }

    private fun surface(): KeecoPhoneSurface? = ActivityLifecycleMonitorRegistry.getInstance()
        .getActivitiesInStage(Stage.RESUMED).filterIsInstance<KeecoPhoneSurface>().lastOrNull()
    private fun View.find(label: String): View? {
        if (contentDescription == label || this is TextView && text.toString() == label) return this
        if (this is ViewGroup) for (index in 0 until childCount) getChildAt(index).find(label)?.let { return it }
        return null
    }
    private fun view(label: String) = surface()?.window?.decorView?.find(label)
    private fun rows() = KeecoInCallService.current()?.rows().orEmpty().also { list ->
        check(list.all { it.number in synthetic })
    }
    private fun click(label: String) {
        waitFor(label) {
            rows()
            val button = view(label)
            check(label != "拨打")
            button?.isShown == true && button.isClickable && button.performClick()
        }
        SystemClock.sleep(350)
    }
    private fun shot(name: String, label: String) {
        waitFor(label) { view(label)?.isShown == true }
        if (options.getString("screenshots") != "1") return
        SystemClock.sleep(240)
        main {
            rows()
            assertFalse(ac.cn.tlaic.keeco.trusted.KeecoDeviceExecutionForeground.resumed)
            val window = requireNotNull(surface()).window
            check(window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
            val view = window.decorView
            val mode = view.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK
            assertEquals(mode != android.content.res.Configuration.UI_MODE_NIGHT_YES,
                androidx.core.view.WindowCompat.getInsetsController(window, view).isAppearanceLightStatusBars)
            val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            try {
                view.draw(Canvas(bitmap))
                File(app.cacheDir, "phone-$name.png").outputStream().use {
                    check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
                }
            } finally { bitmap.recycle() }
        }
    }

    @Test fun pluginTicketsDoNotSurviveSwitchOrRevocation() {
        val issuer = Any()
        val session = JSONObject().put("accountScope", "synthetic").put("expiresAt", System.currentTimeMillis() + 90000)
        fun ticket(action: String = "phoneApp.status") = KeecoCommunicationRoles.ticket(issuer, action, "synthetic")
        try {
            KeecoCommunicationRoles.update(issuer, "phoneApp.session", session)
            val initial = ticket()
            assertNotNull(initial)
            assertNull(KeecoCommunicationRoles.ticket(Any(), "phoneApp.open", "synthetic"))
            assertNull(KeecoCommunicationRoles.ticket(issuer, "phoneApp.open", "different"))
            assertNull(ticket("messageApp.status"))
            KeecoCommunicationRoles.update(issuer, "messageApp.session", session)
            val message = ticket("messageApp.open")
            assertNotNull(message)
            assertNotSame(initial, message)
            KeecoCommunicationRoles.update(issuer, "phoneApp.session", JSONObject())
            assertNull(ticket())
            assertSame(message, ticket("messageApp.status"))
            KeecoCommunicationRoles.update(issuer, "phoneApp.session", session)
            assertNotSame(initial, ticket())
            KeecoCommunicationRoles.update(issuer, "phoneApp.session", session.put("accountScope", "different"))
            assertNull(ticket())
            KeecoCommunicationRoles.update(issuer, "messageApp.session", session.put("expiresAt", 0))
            assertNull(ticket("messageApp.open"))
        } finally { KeecoCommunicationRoles.revoke(issuer) }
    }

    @Test fun onlyPrefillAfterSystemRole() {
        assertTrue(KeecoCommunicationRoles.phoneHeld(app))
        assertTrue(KeecoDeviceSignals.communicationSignalsPaused(app))
        val number = "2025550142"
        fun dial(value: String) = Intent(app, KeecoPhoneActivity::class.java).setAction(Intent.ACTION_DIAL)
            .setData(Uri.fromParts("tel", value, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ActivityScenario.launch<KeecoPhoneActivity>(dial(number)).use {
            shot("dial", number)
            click("删除")
            waitFor("delete") { view("202555014") != null }
            click("2 ABC")
            waitFor("type") { view(number) != null }
            main { assertTrue(rows().isEmpty()) }
        }
        ActivityScenario.launch<KeecoPhoneActivity>(dial("$number;9")).use {
            waitFor("safe dial pad") { view("拨打") != null }
            main {
                assertNull(view(number))
                assertNull(view("$number;9"))
                assertTrue(rows().isEmpty())
            }
        }
    }

    private fun alert(token: String) {
        val posted = app.getSystemService(NotificationManager::class.java).activeNotifications
            .single { it.tag == token }.notification
        val text = posted.extras.toString()
        assertTrue(synthetic.none { text.contains(it) })
        assertNotNull(posted.contentIntent)
    }

    @Test fun injectedIncomingCall() {
        val operation = options.getString("gsmFixture")
        assumeTrue(operation in setOf("answer", "reject", "locked", "multiple", "heldWaiting"))
        assertTrue(KeecoCommunicationRoles.phoneHeld(app))
        waitFor("simulated incoming") { rows().singleOrNull()?.ringing == true }
        lateinit var token: String
        main { token = rows().single().token }
        alert(token)
        if (operation != "locked") main { KeecoInCallService.current()!!.present(token) }
        shot(if (operation == "locked") "locked" else "incoming", "接听")
        if (operation == "locked") {
            main {
                assertNotNull(view("来电号码已隐藏"))
                assertTrue(synthetic.none { view(it) != null })
            }
        }
        if (operation == "reject" || operation == "locked") {
            click("拒接")
        } else {
            click("接听")
            waitFor("active") { rows().singleOrNull()?.active == true }
            shot("active", "挂断")
            alert(token)
            if (operation == "multiple" || operation == "heldWaiting") {
                if (operation == "heldWaiting") {
                    click("保持")
                    waitFor("held first") { rows().any { it.holding && it.token == token } }
                }
                waitFor("call waiting") { rows().size == 2 && rows().any { it.ringing } }
                main { KeecoInCallService.current()!!.present(rows().single { it.ringing }.token) }
                shot("waiting", "拒接")
                click("拒接")
                waitFor("first call retained") { rows().singleOrNull()?.token == token }
                var retainedOnHold = false
                main { retainedOnHold = rows().single().holding }
                if (retainedOnHold) click("恢复")
                waitFor("first active again") { rows().singleOrNull()?.active == true }
            } else {
                click("静音")
                waitFor("muted") { KeecoInCallService.current()?.muted == true }
                shot("muted", "取消静音")
                click("取消静音")
                waitFor("unmuted") { KeecoInCallService.current()?.muted == false }
                click("拨号键盘")
                shot("dtmf", "收起拨号盘")
                click("3 DEF")
                click("#")
                click("收起拨号盘")
                var hold = false
                main { hold = rows().single().canHold }
                if (hold) {
                    click("保持")
                    waitFor("held") { rows().single().holding }
                    shot("onhold", "恢复")
                    click("恢复")
                    waitFor("resumed") { rows().single().active }
                }
            }
            click("挂断")
        }
        waitFor("removed") { rows().isEmpty() }
        waitFor("cleared call alert") { app.getSystemService(NotificationManager::class.java).activeNotifications.none { it.tag == token } }
        main { assertNotEquals(true, KeecoInCallService.current()?.control(token, "answer")) }
    }
}
