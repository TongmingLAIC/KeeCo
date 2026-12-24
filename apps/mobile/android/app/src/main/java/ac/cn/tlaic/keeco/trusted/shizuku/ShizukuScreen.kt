package ac.cn.tlaic.keeco.trusted.shizuku

import ac.cn.tlaic.keeco.KeecoChunkBuffer
import android.app.UiAutomation
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.HandlerThread
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.Display
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Version-adapted shell screen access. No command execution or business data in this process. */
internal class ShizukuScreen(private val context: Context) {
    private var thread: HandlerThread? = null
    private var automation: UiAutomation? = null
    private var binding: JSONObject? = null
    private var lease: ac.cn.tlaic.keeco.trusted.DeviceExecutionLease? = null
    private var target: String? = null
    private var revision = 0L
    private var captured: Pair<String, KeecoChunkBuffer>? = null
    private val writer = ThreadPoolExecutor(1, 1, 30, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(1))
    private val pipes = java.util.concurrent.ConcurrentHashMap.newKeySet<ParcelFileDescriptor>()

    private fun connect(): UiAutomation {
        automation?.let { return it }
        val loop = HandlerThread("keeco-screen-events").also { it.start(); thread = it }
        try {
            val connectionClass = Class.forName("android.app.IUiAutomationConnection")
            val connection = Class.forName("android.app.UiAutomationConnection").getDeclaredConstructor().newInstance()
            val value = UiAutomation::class.java.getConstructor(Looper::class.java, connectionClass)
                .newInstance(loop.looper, connection)
            // Coexist with the person's accessibility services; never suppress or reconfigure them.
            UiAutomation::class.java.getMethod("connect", Int::class.javaPrimitiveType).invoke(value, 1)
            automation = value
            return value
        } catch (error: Exception) { loop.quitSafely(); thread = null; throw error }
    }
    private fun requireTarget(value: UiAutomation, readyDeadline: Long = 0): Rect {
        // Connecting the accessibility client does not make its first window ready.
        // Only open may wait, bounded by the original request; observations fail closed.
        var root = value.rootInActiveWindow
        while (root == null && SystemClock.elapsedRealtime() < readyDeadline) {
            Thread.sleep(minOf(25L, (readyDeadline - SystemClock.elapsedRealtime()).coerceAtLeast(1)))
            root = value.rootInActiveWindow
        }
        val current = root ?: error("target_unavailable")
        try {
            check(SystemClock.elapsedRealtime() < readyDeadline || readyDeadline == 0L) { "expired" }
            check(current.packageName?.toString() == target) { "target_changed" }
            return Rect().also { current.getBoundsInScreen(it); check(!it.isEmpty) }
        } finally { @Suppress("DEPRECATION") current.recycle() }
    }
    @Synchronized fun execute(request: JSONObject, deadline: Long): JSONObject {
        if (Build.VERSION.SDK_INT != 31) throw IllegalStateException("unsupported_screen_operation")
        check(SystemClock.elapsedRealtime() < deadline) { "expired" }
        return when (request.getString("operation")) {
            "open" -> {
                check(binding == null) { "display_busy" }
                val spec = request.getJSONObject("spec")
                require(spec.getString("kind") == "computer" && spec.getString("launchMode") == "attach" &&
                    spec.getString("attachEndpointRef") == "keeco-device-primary-display")
                val next = request.getJSONObject("binding")
                require(next.getString("resourceId") == spec.getString("resourceId"))
                val packageName = spec.getString("appRef")
                require(packageName.length <= 200 && packageName.matches(Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")))
                target = packageName
                try {
                    requireTarget(connect(), minOf(deadline, SystemClock.elapsedRealtime() + 2000)); binding = next
                    lease = ac.cn.tlaic.keeco.trusted.DeviceExecutionLease(next.getString("activationId"), SystemClock.elapsedRealtime())
                }
                catch (error: Exception) { release(); throw error }
                JSONObject().put("binding", next).put("handleRef", "primary-display")
            }
            "human-observe", "observe" -> {
                val current = binding ?: error("display_unbound")
                check(lease?.valid(current.getString("activationId"), SystemClock.elapsedRealtime()) == true) { "execution_window_expired" }
                requireSameBinding(current, request.getJSONObject("binding"))
                requireSameBinding(current, request.getJSONObject("envelope").getJSONObject("binding"))
                val options = request.getJSONObject("request")
                require(options.getJSONArray("modes").toString() == "[\"image\"]")
                val edge = options.optInt("imageLongEdgePx", 1600); require(edge in 64..1600)
                captured = null
                val value = connect()
                val box = requireTarget(value)
                val display = (context.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager).getDisplay(Display.DEFAULT_DISPLAY)
                    ?: error("display_unavailable")
                val size = android.graphics.Point().also { @Suppress("DEPRECATION") display.getRealSize(it) }
                require(size.x.toLong() * size.y in 1..4_000_000L) { "source_pixel_budget" }
                val rotation = display.rotation
                val raw = value.takeScreenshot() ?: error("capture_unavailable")
                val source = if (raw.config == Bitmap.Config.HARDWARE) {
                    try { raw.copy(Bitmap.Config.ARGB_8888, false) ?: error("capture_decode_failed") }
                    finally { raw.recycle() }
                } else raw
                try {
                    require(source.width == size.x && source.height == size.y && display.rotation == rotation) { "display_changed" }
                    requireTarget(value)
                    // Refuse protected/blank content instead of publishing a black success placeholder.
                    val area = Rect(box).apply { intersect(0, 0, source.width, source.height) }
                    check((1..4).any { row -> (1..4).any { col ->
                        source.getPixel(area.left + area.width() * col / 5, area.top + area.height() * row / 5) and 0x00ffffff != 0
                    } }) { "protected_or_blank_surface" }
                    val scale = minOf(1.0, edge.toDouble() / maxOf(source.width, source.height))
                    val scaled = Bitmap.createScaledBitmap(source, maxOf(1, (source.width * scale).toInt()), maxOf(1, (source.height * scale).toInt()), true)
                    try {
                        val bytes = KeecoChunkBuffer(786432)
                        check(scaled.compress(Bitmap.CompressFormat.JPEG, 80, bytes) && bytes.size() > 0) { "encoding_failed" }
                        check(SystemClock.elapsedRealtime() < deadline) { "expired" }
                        val ref = "frame-${++revision}"
                        captured = ref to bytes
                        JSONObject().put("kind", "device-frame").put("binding", current).put("frameRef", ref)
                            .put("byteSize", bytes.size()).put("mimeType", "image/jpeg")
                            .put("widthPx", scaled.width).put("heightPx", scaled.height)
                            .put("logicalWidth", source.width).put("logicalHeight", source.height)
                            .put("rotation", (rotation * 90).toString()).put("revision", revision)
                            .put("targetRef", "display-0:$target").put("capturedAt", Instant.now().toString())
                    } finally { if (scaled !== source) scaled.recycle() }
                } finally { source.recycle() }
            }
            "close" -> {
                val current = binding ?: request.getJSONObject("binding")
                requireSameBinding(current, request.getJSONObject("binding"))
                release()
                JSONObject().put("resourceId", current.getString("resourceId")).put("activationId", current.getString("activationId"))
                    .put("reason", request.getString("reason")).put("cleanedUp", true).put("leftovers", JSONArray())
            }
            else -> error("unsupported_screen_operation")
        }
    }
    private fun requireSameBinding(a: JSONObject, b: JSONObject) {
        require(a.length() == 6 && b.length() == 6 && a.keys().asSequence().all { a.get(it) == b.get(it) }) { "binding_changed" }
    }
    @Synchronized fun renew(next: JSONObject, fence: Long) {
        val current = binding ?: error("display_unbound")
        requireSameBinding(current, next)
        (lease ?: error("execution_window_missing")).renew(current.getString("activationId"), fence, SystemClock.elapsedRealtime())
    }
    @Synchronized fun frame(ref: String): ParcelFileDescriptor {
        val (expected, bytes) = captured ?: error("frame_missing")
        require(ref == expected) { "frame_changed" }
        captured = null
        val pair = ParcelFileDescriptor.createPipe()
        pipes.add(pair[1])
        try {
            writer.execute {
                try { ParcelFileDescriptor.AutoCloseOutputStream(pair[1]).use { output ->
                    for (offset in 0 until bytes.size() step 65536) output.write(bytes.copyChunk(offset))
                } } catch (_: Exception) { /* reader cancellation closes the pipe */ }
                finally { pipes.remove(pair[1]) }
            }
        } catch (error: Exception) { pair.forEach { it.close() }; pipes.remove(pair[1]); throw error }
        return pair[0]
    }
    @Synchronized private fun release() {
        lease?.stop(); lease = null
        captured = null
        pipes.forEach { try { it.close() } catch (_: Exception) {} }; pipes.clear()
        val previous = automation
        try { if (previous != null) UiAutomation::class.java.getMethod("disconnect").invoke(previous) }
        finally { automation = null; thread?.quitSafely(); thread = null; binding = null; target = null }
    }
    fun close() { release(); writer.shutdownNow() }
}
