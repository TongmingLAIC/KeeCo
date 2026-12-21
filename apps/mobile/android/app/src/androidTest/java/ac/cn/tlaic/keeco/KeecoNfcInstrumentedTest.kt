package ac.cn.tlaic.keeco

import android.graphics.Bitmap
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.os.Build
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inspector.WindowInspector
import android.widget.Button
import android.widget.EditText
import android.widget.RadioButton
import android.widget.TextView
import androidx.core.view.drawToBitmap
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class KeecoNfcInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app = instrumentation.targetContext
    private val args = InstrumentationRegistry.getArguments()
    private val sample = "https://example.com/guide"
    private val issuer = Any()
    private val account = "nfc-fixture"

    @Before fun isolated() {
        assumeTrue(Build.VERSION.SDK_INT == 36 && Build.PRODUCT == "sdk_phone64_arm64" &&
            app.packageName == "ac.cn.tlaic.keeco.acceptance" && args.getString("isolatedNfc") == "1")
    }

    @Test fun unsupportedHardwareDoesNotPublishOrAcceptTheActions() {
        assertFalse(KeecoNfcTag.supported(app))
        val native = KeecoDeviceFacilities(app)
        fun call(op: String, data: JSONObject = JSONObject()) = JSONObject(native.call(op, data.toString()))
        try {
            val description = call("describe").getJSONObject("value")
            assertFalse(description.has("nfcTagSession"))
            val session = JSONObject().put("accountScope", account).put("expiresAt", System.currentTimeMillis() + 60000)
            assertTrue(call("nfcTag.session", session).has("error"))
            for (action in KeecoNfcTag.actions) {
                assertFalse(description.getJSONArray("actions").toString().contains(action))
                assertTrue(call("start", JSONObject().put("action", action).put("input", JSONObject())
                    .put("accountScope", account).put("personal", true)).has("error"))
            }
        } finally { call("close") }
    }

    @Test fun androidNdefEncodingRoundTripsThroughTheExistingReader() {
        for ((kind, value) in listOf("url" to sample, "text" to "借阅处\n书架 8")) {
            val bytes = KeecoNfcTag.encode(kind, value)
            val message = NdefMessage(bytes)
            assertArrayEquals(bytes, message.toByteArray())
            assertEquals(bytes.size, message.byteArrayLength)
            val decoded = checkNotNull(KeecoSystemData.decode(message.records.single()))
            assertEquals(kind, decoded.getString("kind"))
            assertEquals(value, decoded.getString("text"))
        }
    }

    private fun labels(view: View): List<TextView> = when (view) {
        is TextView -> listOf(view)
        is ViewGroup -> (0 until view.childCount).flatMap { labels(view.getChildAt(it)) }
        else -> emptyList()
    }
    private fun panel(title: String, block: (View, List<TextView>) -> Unit) {
        val end = SystemClock.elapsedRealtime() + 8000
        while (SystemClock.elapsedRealtime() < end) {
            var found = false
            instrumentation.runOnMainSync {
                val root = WindowInspector.getGlobalWindowViews().singleOrNull {
                    it.isShown && it.width > 0 && it.height > 0 && it.findViewById<Button>(android.R.id.button1) != null &&
                        labels(it).any { field -> field.text.toString() == title }
                } ?: return@runOnMainSync
                assertTrue((root.layoutParams as WindowManager.LayoutParams).flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
                found = true
                block(root, labels(root))
            }
            if (found) return
            SystemClock.sleep(70)
        }
        fail("Missing native sheet")
    }

    private fun preview(root: View, name: String) {
        if (args.getString("syntheticPreview") != "1") return
        val bitmap = root.drawToBitmap()
        try { app.openFileOutput("nfc-$name.png", 0).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) } }
        finally { bitmap.recycle() }
    }

    private class Fixture : KeecoNfcTag.Reader, KeecoNdefWrite.Target {
        override val enabled = true
        override val id = byteArrayOf(1, 2)
        override var connected = false
        override val writable = true
        override val capacity = 144
        var data = NdefMessage(NdefRecord.createTextRecord("zh", "old")).toByteArray()
        var writes = 0
        var stopped = false
        var beforeReturn: () -> Unit = {}
        lateinit var found: (KeecoNdefWrite.Target?) -> Unit
        override fun listen(found: (KeecoNdefWrite.Target?) -> Unit) { this.found = found }
        override fun stop() { stopped = true }
        override fun connect() { connected = true }
        override fun read() = data.copyOf()
        override fun write(message: ByteArray) {
            writes++
            data = NdefMessage(message).toByteArray()
            beforeReturn()
        }
        override fun close() { connected = false }
    }

    @Test fun onlyTheReviewedSyntheticTagMayBeWritten() {
        ActivityScenario.launch(MainActivity::class.java).use { activity ->
            val results = LinkedBlockingQueue<JSONObject>()
            var current: KeecoSystemTask? = null
            fun bind() = KeecoNativeSessions.update(issuer, "nfcTag", JSONObject()
                .put("accountScope", account).put("expiresAt", System.currentTimeMillis() + 60000))
            try {
                for (mode in listOf("cancel", "rediscovered", "expired", "background", "interrupted", "confirmed")) {
                    val target = Fixture()
                    val written = CountDownLatch(1)
                    val resume = CountDownLatch(1)
                    if (mode == "interrupted") target.beforeReturn = {
                        written.countDown()
                        check(resume.await(8, TimeUnit.SECONDS))
                    }
                    activity.onActivity { host ->
                        bind()
                        val ticket = KeecoNativeSessions.ticket(issuer, "nfcTag", account)
                        val task = KeecoSystemTask(host, "nfcTag.write", JSONObject(), account, null, null, null, ticket,
                            { true }, { error("bytes") }, { _, _ -> error("launch") }, { _, _ -> error("permissions") },
                            { results.add(it) }, { error("attachment") })
                        current = task
                        KeecoNfcTag.start(task, target)
                    }
                    panel("写入 NFC 标签") { root, views ->
                        val field = views.filterIsInstance<EditText>().single()
                        val submit = root.findViewById<Button>(android.R.id.button1)
                        assertFalse(submit.isEnabled || field.isSaveEnabled)
                        if (mode == "confirmed") preview(root, "empty")
                        views.filterIsInstance<RadioButton>().single { it.text.toString() == "HTTPS 链接" }.performClick()
                        field.setText("https://user@example.com")
                        assertFalse(submit.isEnabled)
                        field.setText(sample)
                        assertTrue(submit.isEnabled)
                        submit.performClick()
                        assertTrue(field.text.isEmpty())
                    }
                    panel("请贴近 NFC 标签") { root, _ ->
                        if (mode == "confirmed") preview(root, "detect")
                        target.found(target)
                    }
                    panel("核对写入内容") { root, views ->
                        assertTrue(views.any { sample in it.text && "全部覆盖" in it.text })
                        assertEquals(0, target.writes)
                        when (mode) {
                            "background" -> Unit
                            "cancel" -> root.findViewById<Button>(android.R.id.button2).performClick()
                            "rediscovered" -> target.found(target)
                            "expired" -> {
                                KeecoNativeSessions.revoke(issuer)
                                bind()
                                root.findViewById<Button>(android.R.id.button1).performClick()
                            }
                            else -> {
                                if (mode == "confirmed") preview(root, "review")
                                root.findViewById<Button>(android.R.id.button1).performClick()
                            }
                        }
                    }
                    if (mode == "interrupted") {
                        assertTrue(written.await(3, TimeUnit.SECONDS))
                        panel("正在写入并核对") { root, _ ->
                            assertFalse(root.findViewById<Button>(android.R.id.button1).isShown)
                            assertFalse(root.findViewById<Button>(android.R.id.button2).isShown)
                            preview(root, "writing")
                        }
                    }
                    if (mode == "background" || mode == "interrupted") {
                        activity.moveToState(Lifecycle.State.CREATED)
                        resume.countDown()
                        activity.moveToState(Lifecycle.State.RESUMED)
                    }
                    val result = checkNotNull(results.poll(5, TimeUnit.SECONDS))
                    assertTrue(target.stopped)
                    assertFalse(result.toString().contains(sample))
                    assertEquals(if (mode == "confirmed" || mode == "interrupted") 1 else 0, target.writes)
                    when (mode) {
                        "cancel", "background" -> assertEquals("cancelled", result.getString("status"))
                        "interrupted" -> assertEquals("nfc_unverified", result.getString("code"))
                        "rediscovered" -> assertEquals("nfc_changed", result.getString("code"))
                        "expired" -> assertEquals("nfc_session_expired", result.getString("code"))
                        else -> {
                            assertEquals("completed", result.getString("status"))
                            val data = result.getJSONObject("data")
                            assertEquals(4, data.length())
                            assertTrue(data.getBoolean("verified") && data.getBoolean("replaced"))
                            assertEquals("url", data.getString("kind"))
                            assertEquals(target.data.size, data.getInt("bytes"))
                            assertArrayEquals(KeecoNfcTag.encode("url", sample), target.data)
                        }
                    }
                    target.found(target)
                    instrumentation.waitForIdleSync()
                    assertTrue(results.isEmpty())
                }
            } finally {
                instrumentation.runOnMainSync { current?.cancel() }
                KeecoNativeSessions.revoke(issuer)
            }
        }
    }
}
