package ac.cn.tlaic.keeco

import android.app.job.JobScheduler
import android.accessibilityservice.AccessibilityService
import android.content.ContentUris
import android.content.ContentValues
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.os.Build
import android.provider.MediaStore
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

/** Scheduler admission and MediaStore are real. Claim on the main thread before dispatch;
 * the synthetic response never resolves a host or opens a socket. */
@RunWith(AndroidJUnit4::class)
class KeecoDownloadQueueInstrumentedTest {
    private val ui get() = InstrumentationRegistry.getInstrumentation().uiAutomation
    private val screenshots get() = InstrumentationRegistry.getArguments().getString("screenshots") == "1"
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val scheduler get() = context.getSystemService(JobScheduler::class.java)
    private val issuer = Any()
    private val owner = "fixture-" + UUID.randomUUID()
    private val prefix = "KeeCo-" + UUID.randomUUID().toString().take(8)
    private val name = "$prefix.txt"
    private val source = "https://files.example.org/fixture.txt"
    private val queue = KeecoDownloadQueue
    private val resolver get() = context.contentResolver
    private lateinit var activity: ActivityScenario<MainActivity>
    private fun ref() = UUID.randomUUID().toString().replaceRange(14, 15, "7")
    private fun bind(account: String = owner) {
        queue.update(issuer, JSONObject().put("accountScope", account).put("expiresAt", System.currentTimeMillis() + 120000L))
    }

    @Before fun setup() {
        assumeTrue(Build.VERSION.SDK_INT >= 34 && Build.PRODUCT == "sdk_phone64_arm64")
        assumeTrue(context.packageName == "ac.cn.tlaic.keeco.acceptance")
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
        activity = ActivityScenario.launch(MainActivity::class.java)
        bind()
    }

    private fun files(): Map<String, android.net.Uri> {
        val downloads = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val rows = mutableMapOf<String, android.net.Uri>()
        resolver.query(downloads, arrayOf("_id", "_display_name"), "_display_name LIKE ?", arrayOf("$prefix%"), null)!!.use {
            while (it.moveToNext()) rows[it.getString(1)] = ContentUris.withAppendedId(downloads, it.getLong(0))
        }
        return rows
    }

    @After fun cleanup() {
        if (!::activity.isInitialized) return
        queue.revoke(issuer)
        files().values.forEach { resolver.delete(it, null, null) }
        activity.close()
    }

    private fun capture(label: String) {
        SystemClock.sleep(400)
        val image = checkNotNull(ui.takeScreenshot())
        try {
            java.io.File(context.cacheDir, "$label.png").outputStream().use {
                check(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
            }
        } finally { image.recycle() }
    }

    private fun showDownloads() {
        val intent = checkNotNull(KeecoDownloads.intent(context.packageManager))
        activity.onActivity { it.startActivity(intent) }
        val limit = SystemClock.elapsedRealtime() + 8000L
        var clicked = false
        while (SystemClock.elapsedRealtime() < limit) {
            val root = ui.rootInActiveWindow
            if (root?.packageName?.toString() == "com.android.documentsui") {
                if (root.findAccessibilityNodeInfosByText(prefix).size >= 2) {
                    capture("downloads-results")
                    break
                }
                if (!clicked) {
                    val title = root.findAccessibilityNodeInfosByText("KeeCo").firstOrNull { it.text?.toString() == "KeeCo" }
                    val item = title?.let { generateSequence(it) { node -> node.parent }.firstOrNull { node -> node.isClickable } }
                    clicked = item?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
                }
            }
            SystemClock.sleep(200)
        }
        if (clicked) ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
        SystemClock.sleep(300)
        ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
    }

    private fun confirmCancellation(job: KeecoDownloadQueue.Transfer): JSONObject {
        var reply = JSONObject()
        activity.onActivity { host ->
            val request = JSONObject().put("ref", job.ref)
            val task = KeecoSystemTask(host, "downloads.cancel", request, owner, null, null, null, job.ticket,
                { true }, { error("bytes") }, { _, _ -> error("launch") }, { _, _ -> error("permissions") },
                { reply = it }, { error("attachment") })
            task.prepare { title, detail, proceed ->
                KeecoActionSheet(host, task.action).present(title, detail, null, false,
                    { task.finish("cancelled") }, task.review, proceed)
            }
        }
        val limit = SystemClock.elapsedRealtime() + 7000
        while (SystemClock.elapsedRealtime() < limit) {
            val root = ui.rootInActiveWindow
            if (root?.packageName == context.packageName && root.findAccessibilityNodeInfosByText(job.ref.takeLast(12)).isNotEmpty()) {
                assertTrue(root.findAccessibilityNodeInfosByText("返回").isNotEmpty())
                val button = root.findAccessibilityNodeInfosByViewId("android:id/button1").first()
                if (screenshots) capture("download-cancel")
                assertTrue(button.performAction(AccessibilityNodeInfo.ACTION_CLICK))
                instrumentationIdle()
                break
            }
            SystemClock.sleep(100)
        }
        return reply
    }

    private fun instrumentationIdle() = InstrumentationRegistry.getInstrumentation().waitForIdleSync()

    private fun dispatch(host: MainActivity, action: String, ref: String, account: String = owner): JSONObject {
        var output = JSONObject()
        val input = if (action == "downloads.start") JSONObject().put("name", name).put("url", source)
            else JSONObject().put("ref", ref)
        val task = KeecoSystemTask(host, action, input, account, null, null, ref, queue.ticket(issuer, account),
            { true }, { error("bytes") }, { _, _ -> error("launch") }, { _, _ -> error("permissions") },
            { output = it }, { error("attachment") })
        task.guard {
            when (action) {
                "downloads.start" -> queue.start(task)
                "downloads.cancel" -> queue.cancel(task)
                else -> queue.list(task)
            }
        }
        return output
    }

    private fun run(action: String, ref: String, account: String = owner): JSONObject {
        var result = JSONObject()
        activity.onActivity { result = dispatch(it, action, ref, account) }
        return result
    }

    private fun start(): KeecoDownloadQueue.Transfer {
        lateinit var transfer: KeecoDownloadQueue.Transfer
        activity.onActivity { host ->
            val ref = ref()
            val reply = dispatch(host, "downloads.start", ref)
            assertEquals(reply.toString(), "queued", reply.optJSONObject("data")?.optString("state"))
            val spec = scheduler.allPendingJobs.single { it.service.className == KeecoDownloadService::class.java.name }
            val token = spec.extras.getString("token")!!
            try {
                assertEquals(setOf("token"), spec.extras.keySet())
                assertTrue(spec.isUserInitiated)
                assertFalse(spec.isPersisted)
                assertNull(queue.claim(spec.id, token + "-stale"))
                transfer = checkNotNull(queue.claim(spec.id, token))
                assertNull(queue.claim(spec.id, token))
            } finally { scheduler.cancel(spec.id) }
        }
        return transfer
    }

    private fun status(job: KeecoDownloadQueue.Transfer) =
        run("downloads.list", job.ref).getJSONObject("data").getJSONArray("jobs").getJSONObject(0)

    private fun local(bytes: ByteArray, code: Int = 200): Call {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(code)
                .message("Synthetic").header("Location", "https://127.0.0.1/forbidden")
                .body(bytes.toResponseBody()).build()
        }.build()
        return client.newCall(Request.Builder().url(source).build())
    }

    @Test fun progressActualNamesCollisionAndCompletedFileProtection() {
        val names = mutableSetOf<String>()
        val saved = mutableMapOf<String, ByteArray>()
        repeat(2) { index ->
            val content = ByteArray(100000) { ((it + index) % 90).toByte() }
            val job = start()
            var progress = 0L
            queue.execute(job, local(content)) {
                val read = status(job)
                assertEquals("running", read.getString("state"))
                assertTrue(read.getLong("receivedBytes") > progress)
                progress = read.getLong("receivedBytes")
            }
            val result = status(job)
            assertEquals(result.toString(), "completed", result.getString("state"))
            assertEquals(content.size.toLong(), result.getLong("totalBytes"))
            assertEquals(progress, result.getLong("receivedBytes"))
            assertFalse(result.toString().contains("https://"))
            assertFalse(result.toString().contains(owner))
            val actual = result.getString("name")
            assertTrue(actual, actual.endsWith(".txt"))
            assertTrue(names.add(actual))
            saved[actual] = content
            assertEquals("download_unavailable", run("downloads.cancel", job.ref).getString("code"))
            assertEquals("download_unavailable", run("downloads.start", job.ref).getString("code"))
            assertArrayEquals(content, resolver.openInputStream(checkNotNull(files()[actual]))!!.use { it.readBytes() })
        }
        assertEquals(2, files().size)
        for ((label, expected) in saved)
            assertArrayEquals(expected, resolver.openInputStream(checkNotNull(files()[label]))!!.use { it.readBytes() })
        if (screenshots) showDownloads()
    }

    @Test fun rejectsRedirectsAndClearsPartialOutputOnCancelOrAccountSwitch() {
        val data = ByteArray(90000) { 1 }
        val redirect = start()
        queue.execute(redirect, local(data, 302)) { error("no body") }
        assertEquals("http", status(redirect).getString("reason"))
        val cancelled = start()
        queue.execute(cancelled, local(data)) {
            val reply = confirmCancellation(cancelled)
            assertEquals("cancel_requested", reply.getJSONObject("data").getString("state"))
        }
        assertEquals("cancelled", status(cancelled).getString("state"))
        val old = start()
        queue.execute(old, local(data)) { bind("other") }
        assertEquals(0, run("downloads.list", old.ref, "other").getJSONObject("data").getJSONArray("jobs").length())
        assertEquals("download_unavailable", run("downloads.cancel", old.ref, "other").getString("code"))
        assertEquals("job_session_expired", run("downloads.list", old.ref).getString("code"))
        bind()
        assertEquals("interrupted", status(old).getString("reason"))
        assertTrue(files().isEmpty())
    }

    @Test fun recoveryTargetsOnlyRegisteredUnpublishedRows() {
        val a = UUID.randomUUID().toString()
        val b = UUID.randomUUID().toString()
        val unfinished = KeecoDownloadStage.create(context, a)
        val alreadySaved = KeecoDownloadStage.create(context, b)
        val unrelated = KeecoDownloads.stage(resolver, name, "text/plain", byteArrayOf(65)) { true }
        fun pending(uri: android.net.Uri) = resolver.query(uri, arrayOf("is_pending"), null, null, null)!!.use {
            if (it.moveToFirst()) it.getInt(0) else null
        }
        try {
            resolver.openOutputStream(unfinished)!!.use { it.write(byteArrayOf(1, 2)) }
            resolver.openOutputStream(alreadySaved)!!.use { it.write(byteArrayOf(3, 4)) }
            assertEquals(1, pending(unfinished))
            KeecoDownloadStage.recover(context) { true }
            assertEquals(1, pending(unfinished))
            val values = ContentValues().apply { put("is_pending", 0) }
            assertEquals(1, resolver.update(alreadySaved, values, null, null))
            assertEquals(0, pending(alreadySaved))
            KeecoDownloadStage.recover(context) { false }
            assertNull(pending(unfinished))
            assertEquals(0, pending(alreadySaved))
            assertEquals(1, pending(unrelated))
        } finally {
            listOf(unfinished, alreadySaved, unrelated).forEach { runCatching { resolver.delete(it, null, null) } }
        }
    }

    @Test fun queuedCancellationRemovesOnlyTheMatchingJob() {
        activity.onActivity { host ->
            val ref = ref()
            assertEquals("queued", dispatch(host, "downloads.start", ref).getJSONObject("data").getString("state"))
            val cancelled = dispatch(host, "downloads.cancel", ref)
            assertEquals("cancelled", cancelled.getJSONObject("data").getString("state"))
            assertTrue(scheduler.allPendingJobs.none { it.service.className == KeecoDownloadService::class.java.name })
        }
    }
}
