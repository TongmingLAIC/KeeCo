package ac.cn.tlaic.keeco

import android.content.ClipData
import android.content.ContentValues
import android.provider.MediaStore
import android.view.accessibility.AccessibilityNodeInfo
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class KeecoIncomingFilesInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val authority get() = "fixture." + instrumentation.context.packageName + ".shares"
    private fun fixture(label: String) = Uri.parse("content://$authority/$label")
    private fun sender(mode: String) {
        val shell = instrumentation.uiAutomation.executeShellCommand(
            "am start -W -n " + instrumentation.context.packageName + "/ac.cn.tlaic.keeco.ShareFixtureSender --es mode " + mode
        )
        val result = ParcelFileDescriptor.AutoCloseInputStream(shell).bufferedReader().use { it.readText() }
        check("Error" !in result) { result }
    }

    @Before fun isolated() {
        assumeTrue(context.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64")
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
    }

    private fun await(done: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8000L
        while (!done()) {
            check(SystemClock.elapsedRealtime() < deadline) { "Share timed out" }
            SystemClock.sleep(50)
        }
    }
    private fun share(vararg labels: String) = Intent(Intent.ACTION_SEND_MULTIPLE)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(labels.map(::fixture)))
    private fun read(intent: Intent) = KeecoIncomingFiles.read(context, intent, shared = true) { true }
    private fun bind(account: String, ttl: Long = 60000L) = JSONObject().put("accountScope", account)
        .put("expiresAt", System.currentTimeMillis() + ttl)

    @Test fun externalSenderDeliversCaptionAndCrossFileChunksOnlyOnce() {
        ActivityScenario.launch(MainActivity::class.java).use {
            val native = KeecoDeviceFacilities(context)
            fun call(command: String, request: JSONObject = JSONObject()) =
                JSONObject(native.call(command, request.toString()))
            fun describe() = call("describe").getJSONObject("value")
            fun receive(): Pair<JSONObject, JSONObject> {
                val id = call("start", JSONObject().put("action", "share.receive").put("input", JSONObject())
                    .put("accountScope", "acceptance-owner")).getInt("value")
                val job = JSONObject().put("id", id)
                var result = JSONObject()
                await {
                    result = call("poll", job).getJSONObject("value")
                    result.optString("status") != "pending"
                }
                return job to result
            }
            try {
                assertTrue(describe().getBoolean("shareSession"))
                call("share.session", bind("acceptance-owner"))
                sender("multiple")
                await { describe().optBoolean("shared") }
                val (job, result) = receive()
                assertEquals(result.toString(), "completed", result.optString("status"))
                assertEquals("KeeCo share fixture", result.getJSONObject("data").getString("text"))
                val files = result.getJSONArray("files")
                assertEquals(2, files.length())
                assertEquals("slow.txt", files.getJSONObject(0).getString("name"))
                assertEquals(3, files.getJSONObject(0).getInt("sizeBytes"))
                assertEquals(65540, files.getJSONObject(1).getInt("sizeBytes"))
                assertFalse(result.toString().contains("content://"))
                fun chunk(offset: Int) = Base64.decode(call("read", job.put("offset", offset)).getString("value"), Base64.NO_WRAP)
                assertArrayEquals("AAA".toByteArray() + ByteArray(65533) { 66 }, chunk(0))
                assertArrayEquals(ByteArray(7) { 66 }, chunk(65536))
                assertTrue(call("read", job.put("offset", 65543)).has("error"))
                assertFalse(describe().optBoolean("shared"))
                call("release", job)
                assertTrue(call("read", job.put("offset", 0)).has("error"))
                assertEquals("share_unavailable", receive().second.optString("code"))
            } finally { call("close") }
        }
    }

    @Test fun preservesSingleAndTextFormatsAndRejectsOversizedIncompleteOrAmbiguousBatches() {
        sender("grant")
        val single = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, fixture("first"))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        assertEquals("first.txt", read(single).result.getString("name"))
        val caption = read(single.putExtra(Intent.EXTRA_TEXT, "line 1\nline 2")).result
        assertEquals("first.txt", caption.getJSONArray("files").getJSONObject(0).getString("name"))
        assertEquals("line 1\nline 2", caption.getJSONObject("data").getString("text"))
        val plain = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "hello")
        assertEquals("hello", read(plain).result.getJSONObject("data").getString("text"))
        val max = share("a", "b", "c", "d", "e", "f", "g", "unknown")
        assertEquals(8, read(max).result.getJSONArray("files").length())
        val large = read(share("large"))
        assertEquals(KeecoDeviceData.LIMIT, large.bytes.size())
        large.bytes.reset()
        val mismatch = share("first", "second").apply { clipData = ClipData.newRawUri("test", fixture("first")) }
        for (candidate in listOf(share(), share("a", "b", "c", "d", "e", "f", "g", "first", "second"),
            share("first", "empty"), share("first", "short"), share("first", "large"), share("oversize"),
            share("first", "first"), mismatch, plain.putExtra(Intent.EXTRA_TEXT, "x".repeat(8001)))) {
            val rejected = read(candidate)
            assertEquals("failed", rejected.result.getString("status"))
            assertEquals(0, rejected.bytes.size())
            assertFalse(rejected.result.has("files"))
        }
    }

    @Test fun neverUsesAppPrivateOrAmbientReadAccess() {
        sender("grant")
        val candidates = listOf(share("first").setFlags(0), share("first", "no-grant"),
            *listOf("content://" + context.packageName + ".fileprovider/exports/x",
                "content://0@" + context.packageName + ".published/document/x", "file:///tmp/x").map {
                Intent(Intent.ACTION_SEND).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    .putExtra(Intent.EXTRA_STREAM, Uri.parse(it))
            }.toTypedArray())
        for (candidate in candidates) {
            val rejected = read(candidate)
            assertEquals("permission_denied", rejected.result.getString("code"))
            assertEquals(0, rejected.bytes.size())
        }
    }

    @Test fun pickerHonoursClipOrderAndRejectsNonVisualOrInvalidSelections() {
        sender("grant")
        val result = Intent().apply {
            data = fixture("first")
            clipData = ClipData.newRawUri("first", fixture("first")).apply { addItem(ClipData.Item(fixture("second"))) }
        }
        fun pick(media: Boolean) = KeecoIncomingFiles.read(context, result, false, media) { true }
        assertEquals(2, pick(false).result.getJSONArray("files").length())
        assertEquals("failed", pick(true).result.getString("status"))
        result.data = fixture("unknown")
        assertEquals("failed", pick(false).result.getString("status"))
    }

    @Test fun systemFileAndPhotoPickersDeliverTwoOrderedFiles() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("syntheticMedia") == "1")
        assumeTrue(Build.VERSION.SDK_INT >= 33)
        val media = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val resolver = context.contentResolver
        val names = listOf(16, 48).associate { size ->
            ("KeeCo-" + java.util.UUID.randomUUID().toString().take(7) + ".png") to
                context.assets.open("public/favicon-$size.png").use { it.readBytes() }
        }
        val inserted = mutableListOf<Uri>()
        val native = KeecoDeviceFacilities(context)
        try {
            for ((name, bytes) in names) {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, "image/png")
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = checkNotNull(resolver.insert(media, values))
                inserted.add(uri)
                resolver.openOutputStream(uri)!!.use { it.write(bytes) }
                resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            }
            ActivityScenario.launch(MainActivity::class.java).use {
                val ui = instrumentation.uiAutomation
                for (action in listOf("file.pick", "media.pick")) {
                    val request = JSONObject().put("action", action).put("input", JSONObject())
                    val id = JSONObject(native.call("start", request.toString())).getInt("value")
                    val job = JSONObject().put("id", id)
                    val photos = action == "media.pick"
                    val provider = if (photos) "com.android.providers.media.module" else "com.android.documentsui"
                    val rootId = if (photos) "icon_thumbnail" else "item_root"
                    fun nodes(id: String): List<AccessibilityNodeInfo> {
                        val root = ui.rootInActiveWindow ?: return emptyList()
                        if (root.packageName?.toString() != provider) return emptyList()
                        return root.findAccessibilityNodeInfosByViewId("$provider:id/$id")
                    }
                    fun items() = nodes(rootId).mapNotNull { node ->
                        if (photos) generateSequence(node) { it.parent }.firstOrNull { it.isClickable }
                        else node.takeIf { it.findAccessibilityNodeInfosByViewId("android:id/title")
                            .any { title -> title.text?.toString() in names } }
                    }
                    await { items().size >= 2 }
                    SystemClock.sleep(300)
                    for (index in 0..1) {
                        val click = if (!photos && index == 0) AccessibilityNodeInfo.ACTION_LONG_CLICK
                            else AccessibilityNodeInfo.ACTION_CLICK
                        assertTrue("$action #$index", items()[index].performAction(click))
                        SystemClock.sleep(350)
                    }
                    if (InstrumentationRegistry.getArguments().getString("screenshots") == "1") {
                        val image = checkNotNull(ui.takeScreenshot())
                        try {
                            java.io.File(context.cacheDir, "$action.png").outputStream().use {
                                check(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
                            }
                        } finally { image.recycle() }
                    }
                    val submit = if (photos) "button_add" else "action_menu_select"
                    await { nodes(submit).firstOrNull()?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true }
                    var result = JSONObject()
                    await {
                        result = JSONObject(native.call("poll", job.toString())).getJSONObject("value")
                        result.optString("status") != "pending"
                    }
                    assertEquals("$action: $result", "completed", result.optString("status"))
                    val files = result.getJSONArray("files")
                    assertEquals(2, files.length())
                    val bytes = Base64.decode(JSONObject(native.call("read", job.put("offset", 0).toString()))
                        .getString("value"), Base64.NO_WRAP)
                    var offset = 0
                    val sizes = mutableSetOf<Int>()
                    for (i in 0..1) {
                        val file = files.getJSONObject(i)
                        val size = file.getInt("sizeBytes")
                        assertTrue(sizes.add(size))
                        assertEquals("image/png", file.getString("mediaType"))
                        assertArrayEquals(names.values.single { it.size == size }, bytes.copyOfRange(offset, offset + size))
                        offset += size
                    }
                    assertEquals(offset, bytes.size)
                    native.call("release", job.toString())
                }
            }
        } finally {
            native.call("close", "{}")
            inserted.forEach { resolver.delete(it, null, null) }
        }
    }

    @Test fun stoppedPluginClearsSharesAndRejectsNewIntentsBeforeHostRecreation() {
        val preferences = context.getSharedPreferences("test-handoff-stop", 0)
        val owner = Any()
        val text = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "share")
        fun create() = KeecoSharedInbox({ preferences }) {}
        val inbox = create()
        val restarted = create()
        try {
            assertTrue(preferences.edit().clear().commit())
            inbox.accept(context, text)
            inbox.update(owner, bind("owner"), context)
            await { inbox.pending(owner) }
            inbox.update(owner, JSONObject().put("stopped", true), context)
            assertFalse(inbox.pending(owner))
            inbox.update(owner, JSONObject(), context)
            restarted.accept(context, text)
            restarted.update(owner, bind("owner"), context)
            assertFalse(restarted.pending(owner))
            restarted.accept(context, Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "fresh"))
            await { restarted.pending(owner) }
            val job = Any()
            assertTrue(restarted.claim(owner, "owner", job))
            assertEquals("fresh", restarted.result(job)?.getJSONObject("data")?.getString("text"))
        } finally {
            inbox.close(owner)
            restarted.close(owner)
            context.deleteSharedPreferences("test-handoff-stop")
        }
    }

    @Test fun accountRotationRevokesPendingInflightAndClaimedDataIncludingAfterExpiry() {
        sender("grant")
        val owner = Any()
        val inbox = KeecoSharedInbox {}
        val job = Any()
        try {
            inbox.accept(context, share("first"))
            assertFalse(inbox.pending(owner))
            inbox.update(owner, bind("a"))
            await { inbox.pending(owner) }
            assertFalse(inbox.claim(owner, "b", job))
            assertTrue(inbox.claim(owner, "a", job))
            inbox.update(owner, bind("a"))
            assertArrayEquals("AAA".toByteArray(), inbox.read(job, 0))
            inbox.accept(context, share("slow"))
            inbox.update(owner, bind("b"))
            SystemClock.sleep(900)
            assertFalse(inbox.pending(owner))
            assertNull(inbox.result(job))
            assertTrue(runCatching { inbox.read(job, 0) }.isFailure)
            inbox.accept(context, share("first"))
            await { inbox.pending(owner) }
            inbox.update(owner, bind("b", 100))
            SystemClock.sleep(200)
            inbox.update(owner, bind("a"))
            assertFalse(inbox.pending(owner))
            inbox.accept(context, Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "a"))
            await { inbox.pending(owner) }
            inbox.update(owner, JSONObject())
            inbox.update(owner, bind("b"))
            assertFalse(inbox.pending(owner))
            inbox.accept(context, share("first"))
            await { inbox.pending(owner) }
            inbox.close(owner)
            assertFalse(inbox.pending(owner))
        } finally { inbox.close(owner) }
    }
}
