package ac.cn.tlaic.keeco

import android.graphics.pdf.PdfDocument
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.util.UUID

/** Drives only our offline test printer on an explicitly disposable emulator. */
@RunWith(AndroidJUnit4::class)
class KeecoPrintJobsInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation
    private lateinit var activity: ActivityScenario<MainActivity>
    private lateinit var native: KeecoDeviceFacilities
    private val owner = "fixture-" + UUID.randomUUID()
    private val ref = UUID.randomUUID().toString().replaceRange(14, 15, "7")
    private val name = "KeeCo-print-test.pdf"

    @Before fun setup() {
        assumeTrue(context.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64")
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        activity = ActivityScenario.launch(MainActivity::class.java)
        native = KeecoDeviceFacilities(context)
    }
    @After fun cleanup() {
        if (::native.isInitialized) native.call("close", "{}")
        if (::activity.isInitialized) activity.close()
    }

    private fun evidence(label: String) {
        if (InstrumentationRegistry.getArguments().getString("screenshots") != "1") return
        SystemClock.sleep(300)
        val image = checkNotNull(ui.takeScreenshot())
        try {
            java.io.File(context.cacheDir, "$label.png").outputStream().use {
                check(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally { image.recycle() }
    }

    private fun pdf(): ByteArray {
        val document = PdfDocument()
        try {
            val page = document.startPage(PdfDocument.PageInfo.Builder(480, 720, 1).create())
            page.canvas.drawText("KeeCo offline test document", 50f, 90f, android.graphics.Paint().apply { textSize = 20f })
            document.finishPage(page)
            return ByteArrayOutputStream().apply { document.writeTo(this) }.toByteArray()
        } finally { document.close() }
    }

    private fun call(method: String, body: JSONObject) = JSONObject(native.call(method, body.toString()))
    private fun click(node: AccessibilityNodeInfo?): Boolean =
        node?.let { generateSequence(it) { current -> current.parent }.firstOrNull { current -> current.isClickable } }
            ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true

    private fun await(label: String, work: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + 18000L
        while (!work()) {
            if (SystemClock.elapsedRealtime() >= until) {
                val root = ui.rootInActiveWindow
                val labels = mutableListOf<String>()
                fun visit(node: AccessibilityNodeInfo) {
                    if (node.text != null || node.isClickable)
                        labels.add((node.viewIdResourceName ?: "-") + "/" + (node.text ?: node.contentDescription))
                    for (i in 0 until node.childCount) node.getChild(i)?.let { visit(it) }
                }
                if (root?.packageName == "com.android.printspooler") visit(root)
                error("$label " + root?.packageName + " " + labels.take(22))
            }
            SystemClock.sleep(120)
        }
    }

    private fun launch(action: String, account: String = owner, input: JSONObject = JSONObject().put("ref", ref)): Int {
        val request = JSONObject().put("action", action).put("approved", true).put("accountScope", account)
            .put("jobRef", ref).put("input", input)
        return call("start", request).getInt("value")
    }

    private fun poll(id: Int): JSONObject {
        val body = JSONObject().put("id", id)
        var result = JSONObject()
        try {
            await("poll") {
                result = call("poll", body).getJSONObject("value")
                result.optString("status") != "pending"
            }
            return result
        } finally { call("release", body) }
    }

    private fun waitForSheet(id: Int, label: String, approve: Boolean, screenshot: String? = null) {
        await("confirm $label") {
            val receipt = call("poll", JSONObject().put("id", id)).getJSONObject("value")
            check(receipt.optString("status") == "pending") { receipt.toString() }
            val root = ui.rootInActiveWindow ?: return@await false
            if (root.packageName != context.packageName || root.findAccessibilityNodeInfosByText(label).isEmpty())
                return@await false
            val button = root.findAccessibilityNodeInfosByViewId(if (approve) "android:id/button1" else "android:id/button2")
                .firstOrNull() ?: return@await false
            if (screenshot != null) evidence(screenshot)
            click(button)
        }
    }

    private fun submit() {
        val job = launch("print.pdf", input = JSONObject().put("attachmentId", ref))
        val payload = Base64.encodeToString(pdf(), Base64.NO_WRAP)
        assertFalse(call("append", JSONObject().put("id", job).put("offset", 0).put("data", payload)).has("error"))
        assertFalse(call("present", JSONObject().put("id", job).put("name", name).put("mediaType", "application/pdf")).has("error"))
        waitForSheet(job, name, true)
        var clicked = false
        var expanded = false
        await("offline printer") {
            val root = ui.rootInActiveWindow ?: return@await false
            if (clicked && root.packageName == context.packageName && activity.state == Lifecycle.State.RESUMED)
                return@await true
            if (root.packageName != "com.android.printspooler") return@await false
            fun item(id: String) = root.findAccessibilityNodeInfosByViewId("com.android.printspooler:id/$id").firstOrNull()
            val fixture = root.findAccessibilityNodeInfosByText("KeeCo Test Printer")
                .firstOrNull { it.text?.toString() == "KeeCo Test Printer" }
            when {
                clicked -> click(root.findAccessibilityNodeInfosByViewId("android:id/button1").firstOrNull())
                fixture != null && item("print_button")?.isEnabled == true -> {
                    evidence("print-preview")
                    clicked = click(item("print_button"))
                }
                fixture != null && item("print_button") == null -> {
                    click(fixture)
                    SystemClock.sleep(300)
                }
                fixture == null && !expanded -> expanded = click(item("destination_spinner"))
            }
            false
        }
        val result = poll(job)
        assertEquals(result.toString(), "completed", result.getString("status"))
        val data = result.getJSONObject("data")
        assertEquals(ref, data.getString("ref"))
        assertTrue(data.getString("state") in setOf("queued", "started", "blocked"))
    }

    @Test fun systemPrinterTracksOnlyThisAccountAndRequestsCancellation() {
        submit()
        val foreign = poll(launch("print.jobs", "other"))
        assertEquals(0, foreign.getJSONObject("data").getJSONArray("jobs").length())
        assertEquals("print_unavailable", poll(launch("print.cancel", "other")).getString("code"))
        val list = poll(launch("print.jobs")).getJSONObject("data")
        val row = list.getJSONArray("jobs").getJSONObject(0)
        assertEquals(name, row.getString("name"))
        assertEquals(ref, row.getString("ref"))
        assertTrue(row.getString("createdAt").endsWith("Z"))
        assertFalse(list.toString().contains(owner))
        assertTrue(row.getString("state") in setOf("queued", "started", "blocked"))
        val id = launch("print.cancel")
        waitForSheet(id, name, true, "print-cancel")
        val receipt = poll(id)
        assertTrue(receipt.toString(), receipt.getJSONObject("data").getString("state") in
            setOf("cancelled", "cancel_requested"))
        await("spooler cancellation") {
            val updated = poll(launch("print.jobs")).getJSONObject("data").getJSONArray("jobs").getJSONObject(0)
            updated.getString("state") in setOf("cancelled", "unavailable")
        }
        assertEquals("print_unavailable", poll(launch("print.cancel")).getString("code"))
    }

    @Test fun fullUrlIsShownAndStartCanBeDeclinedBeforeAnyNetworkAccess() {
        val description = call("describe", JSONObject()).getJSONObject("value")
        assertTrue(description.getBoolean("jobsSession"))
        call("jobs.session", JSONObject().put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + 60000L))
        if (InstrumentationRegistry.getArguments().getString("screenshots") == "1") SystemClock.sleep(7000)
        for (depth in listOf(1, 100)) {
            val source = "https://files.example.org/" + "reports/".repeat(depth) + "example.pdf"
            val job = launch("downloads.start", input = JSONObject().put("name", "example.pdf").put("url", source))
            waitForSheet(job, source, false, if (depth == 1) "download-source" else "download-long-source")
            assertEquals("cancelled", poll(job).getString("status"))
        }
        assertEquals(0, poll(launch("downloads.list")).getJSONObject("data").getJSONArray("jobs").length())
        call("jobs.session", JSONObject())
        assertEquals("job_session_expired", poll(launch("downloads.list")).getString("code"))
    }
}
