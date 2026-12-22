package ac.cn.tlaic.keeco.trusted.shizuku

import android.app.Activity
import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.*
import ac.cn.tlaic.keeco.trusted.KeecoDeviceExecutionWindow
import moe.shizuku.server.IShizukuService
import org.json.JSONArray
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.security.SecureRandom
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Bounded asynchronous Binder lane. No Binder transaction runs on the QuickJS or UI thread. */
class KeecoShizukuClient(private val context: Context, private val wake: () -> Unit) : Application.ActivityLifecycleCallbacks, ac.cn.tlaic.keeco.KeecoPrivilegedSettings {
    private val app = context.applicationContext as Application
    private val wireSequence = java.util.concurrent.atomic.AtomicLong()
    private val worker = ThreadPoolExecutor(1, 1, 30, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(8))
    private val queries = ThreadPoolExecutor(1, 1, 30, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(8))
    private val monitor = Executors.newSingleThreadScheduledExecutor()
    private var watch: java.util.concurrent.ScheduledFuture<*>? = null
    private val events = ArrayDeque<String>()
    private data class Pending(val epoch: String, val deadline: Long)
    private val pending = LinkedHashMap<Long, Pending>()
    private data class Frame(val handle: Long, val epoch: String, val expires: Long, val bytes: ac.cn.tlaic.keeco.KeecoChunkBuffer)
    private var frame: Frame? = null
    private val frameReads = java.util.concurrent.ConcurrentHashMap<Long, android.os.ParcelFileDescriptor>()
    private var sequence = 0L
    private var epoch = nonce()
    private var state = "not-started"
    private val access = ShizukuAccessState(ac.cn.tlaic.keeco.trusted.KeecoDeviceExecutionForeground.resumed)
    private val foreground get() = access.foreground || (screenBinding != null && KeecoDeviceExecutionWindow.active())
    private var windowSupported = false
    @Volatile private var windowNotificationReady = false
    private var screenBinding: JSONObject? = null
    private var screenClosed = false
    private data class RetiredWindow(val binding: JSONObject, val endpoint: IBinder)
    private val retiredWindows = LinkedHashMap<String, RetiredWindow>()
    private data class OwnedBinding(val args: Shizuku.UserServiceArgs, val connection: ServiceConnection)
    private val releases = ShizukuReleaseLedger<OwnedBinding>()
    private var closed = false
    private var invalidating = false
    private var service: IKeecoDeviceExecution? = null
    private var binding: Shizuku.UserServiceArgs? = null
    private var connection: ServiceConnection? = null
    private var serviceDeath: IBinder.DeathRecipient? = null
    private var secret = ""
    private var owner: IBinder? = null
    private val received = Shizuku.OnBinderReceivedListener { inspect() }
    private val dead = Shizuku.OnBinderDeadListener { invalidate("disconnected") }
    private val permission = Shizuku.OnRequestPermissionResultListener { code, result ->
        synchronized(this) {
            if (closed || !access.pending(code)) return@OnRequestPermissionResultListener
            if (result == PackageManager.PERMISSION_GRANTED) access.grant(code, true)?.let { ready -> enqueue { bind(ready) } }
            else { access.grant(code, false); invalidate("revoked") }
        }
    }
    init {
        app.registerActivityLifecycleCallbacks(this)
        Shizuku.addBinderReceivedListenerSticky(received)
        Shizuku.addBinderDeadListener(dead)
        Shizuku.addRequestPermissionResultListener(permission)
        inspect()
    }
    @Synchronized private fun startWatch() {
        watch?.cancel(false)
        watch = monitor.scheduleWithFixedDelay({
            refreshWindowConditions()
            val active = synchronized(this) { state == "ready" || state == "binding" }
            if (active && !freshGrant()) invalidate("revoked")
            val expired = synchronized(this) {
                if (frame?.let { it.expires <= SystemClock.elapsedRealtime() } == true) frame = null
                pending.filterValues { it.deadline <= SystemClock.elapsedRealtime() }.keys.toList()
            }
            expired.forEach { complete(it, null, "interrupted") }
        }, 1, 1, TimeUnit.SECONDS)
    }
    private fun nonce(): String = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    private fun enqueue(task: () -> Unit) {
        try { worker.execute { try { task() } catch (_: Exception) { invalidate("disconnected") } } }
        catch (_: java.util.concurrent.RejectedExecutionException) { invalidate("disconnected") }
    }
    /** Bypass the SDK's permissionGranted cache through the official server AIDL. */
    private fun freshGrant(): Boolean = try {
        val binder = Shizuku.getBinder()
        binder != null && binder.isBinderAlive && supported() && IShizukuService.Stub.asInterface(binder).checkSelfPermission()
    } catch (_: Exception) { false }
    private fun supported() = ShizukuAccessState.supported(Build.VERSION.SDK_INT, Shizuku.getVersion(), Shizuku.getUid(), Process.myUid() / 100000)
    private fun inspect() = enqueue {
        refreshWindowConditions()
        val next = try {
            if (!Shizuku.pingBinder()) {
                try { context.packageManager.getApplicationInfo("moe.shizuku.privileged.api", 0); "not-started" }
                catch (_: PackageManager.NameNotFoundException) { "not-installed" }
            } else if (!supported()) "unsupported"
            else if (!freshGrant()) "permission-required" else "disconnected"
        } catch (_: Exception) { "disconnected" }
        synchronized(this) { if (!closed && state !in setOf("ready", "binding", "requesting")) state = next }
    }
    @Synchronized fun status(): String = JSONObject().put("state", state).put("incarnation", epoch)
        .put("readQueries", !closed && foreground && state == "ready").put("stopConfirmed", false).put("cleanupPending", state !in setOf("ready", "binding") && !releases.isEmpty()).toString()
    @Synchronized fun describe(): String = JSONObject().put("abi", 1).put("backend", "shizuku-shell").put("incarnation", epoch)
        .put("readQueries", !closed && foreground && state == "ready")
        .put("capabilities", JSONObject("""{"protocolVersion":{"major":1,"minor":0},"providerId":"android-device","providerVersion":"1.0.0","surfaceKinds":["mobile-screen"],"observationModes":[],"actions":[],"executionModes":[],"backgroundActions":[],"viewTransports":[],"fileTransfer":{"upload":false,"download":false},"inputModalities":[],"platform":{"os":"android","arch":"other"},"permissionStates":[],"available":false}""").apply {
            if (screenEnabled() && !closed && foreground && state == "ready") {
                put("available", !windowSupported || windowNotificationReady).put("observationModes", JSONArray().put("image"))
                    .put("executionModes", JSONArray().put("foreground")).put("viewTransports", JSONArray().put("native-frame"))
                if (windowSupported && !windowNotificationReady) put("availabilityReason", "device_stop_notification_required")
            }
        }).toString()
    private fun screenEnabled() = Build.VERSION.SDK_INT == 31 && context.packageName == "ac.cn.tlaic.keeco.acceptance.shizuku" &&
        context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_TEST_ONLY != 0
    fun windowCapable() = screenEnabled()
    private fun refreshWindowConditions() {
        if (!windowSupported) return
        windowNotificationReady = try {
            val manager = context.getSystemService(android.app.NotificationManager::class.java)
            androidx.core.app.NotificationManagerCompat.from(context).areNotificationsEnabled() &&
                manager.getNotificationChannel(KeecoDeviceExecutionWindow.CHANNEL)?.importance != android.app.NotificationManager.IMPORTANCE_NONE
        } catch (_: Exception) { false }
    }
    @Synchronized fun enableWindow() { check(screenEnabled() && !closed); windowSupported = true; inspect() }
    @Synchronized fun renewWindow(raw: String, fence: Long) {
        val current = screenBinding ?: error("device_window_missing")
        val next = JSONObject(raw)
        require(raw.length <= 2048 && current.length() == next.length() && current.keys().asSequence().all { current.get(it) == next.get(it) })
        check(!screenClosed && KeecoDeviceExecutionWindow.active(current.getString("activationId")))
        val target = service ?: error("unavailable")
        val currentEpoch = epoch
        val capturedSecret = secret
        enqueue {
            if (!freshGrant()) { invalidate("revoked"); return@enqueue }
            synchronized(target) {
                check(synchronized(this) { epoch == currentEpoch && screenBinding != null && !screenClosed })
                target.renewWindow(capturedSecret, wireSequence.incrementAndGet(), SystemClock.elapsedRealtime() + 5000, raw, fence)
            }
            synchronized(this) {
                check(epoch == currentEpoch && screenBinding != null && !screenClosed)
                KeecoDeviceExecutionWindow.renew(current.getString("activationId"), fence)
            }
        }
    }
    @Synchronized fun stopWindow(resourceId: String) {
        if (screenBinding?.getString("resourceId") == resourceId) KeecoDeviceExecutionWindow.stop()
    }
    @Synchronized fun finishWindow(resourceId: String) {
        val current = screenBinding ?: return
        require(current.getString("resourceId") == resourceId && screenClosed)
        KeecoDeviceExecutionWindow.finish(current.getString("activationId"))
        screenBinding = null
    }
    @Synchronized fun cleanupWindow(raw: String): String {
        require(raw.length <= 2048)
        val requested = JSONObject(raw)
        val retired = retiredWindows[requested.getString("activationId")]
        if (retired == null || requested.length() != retired.binding.length() ||
            requested.keys().asSequence().any { requested.get(it) != retired.binding.get(it) })
            return JSONObject().put("state", "unknown").put("binding", JSONObject.NULL).toString()
        return JSONObject().put("state", if (retired.endpoint.isBinderAlive) "pending" else "gone")
            .put("binding", retired.binding).toString()
    }
    fun control(operation: String): String {
        when (operation) {
            "status" -> if (!closed) inspect()
            "request-permission" -> {
                val requestCode: Int
                synchronized(this) {
                    check(!closed && foreground) { "foreground_required" }
                    if (state in setOf("binding", "requesting", "ready")) return status()
                    check(releases.isEmpty()) { "cleanup_pending" }
                    requestCode = requestCodes.incrementAndGet()
                    check(requestCode > 0) { "request_code_exhausted" }
                    access.begin(requestCode); state = "requesting"
                }
                enqueue {
                    if (!synchronized(this) { !closed && access.pending(requestCode) }) return@enqueue
                    if (!Shizuku.pingBinder()) { invalidate("not-started"); return@enqueue }
                    if (!supported()) { invalidate("unsupported"); return@enqueue }
                    if (freshGrant()) {
                        val ready = synchronized(this) { if (closed) null else access.grant(requestCode, true) }
                        if (ready != null) bind(ready)
                    } else {
                        // requestPermission is Binder IPC too; no UI/QuickJS thread transaction.
                        val allowed = synchronized(this) { !closed && foreground && access.pending(requestCode) }
                        if (allowed) Shizuku.requestPermission(requestCode)
                    }
                }
            }
            "suspend" -> invalidate("disconnected", preservePermissionRequest = true)
            "disconnect" -> invalidate("disconnected")
            else -> throw IllegalArgumentException("unsupported_control")
        }
        return status()
    }
    private fun bind(requestCode: Int) {
        if (!synchronized(this) { !closed && access.canBind(requestCode) }) return
        if (!freshGrant()) { invalidate("revoked"); return }
        val current: String
        val args: Shizuku.UserServiceArgs
        synchronized(this) {
            if (closed || !access.canBind(requestCode) || service != null || binding != null || !releases.isEmpty()) return
            access.bound(requestCode)
            epoch = nonce(); current = epoch; secret = nonce(); state = "binding"
            args = Shizuku.UserServiceArgs(ComponentName(context, KeecoShizukuService::class.java))
                .daemon(false).tag("keeco-readonly-$current").version(1).processNameSuffix("keeco_readonly")
            binding = args
            startWatch()
        }
        val conn = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) = enqueue {
                val remote = IKeecoDeviceExecution.Stub.asInterface(binder)
                val token = Binder()
                val capturedSecret = synchronized(this@KeecoShizukuClient) {
                    if (epoch != current || closed || !foreground) return@enqueue
                    secret
                }
                if (!freshGrant()) { invalidate("revoked"); return@enqueue }
                remote.connect(token, capturedSecret)
                val deathRecipient = IBinder.DeathRecipient { if (synchronized(this@KeecoShizukuClient) { epoch == current }) invalidate("disconnected") }
                binder.linkToDeath(deathRecipient, 0)
                synchronized(this@KeecoShizukuClient) {
                    if (epoch != current || closed || !foreground) { binder.unlinkToDeath(deathRecipient, 0); return@enqueue }
                    service = remote; owner = token; serviceDeath = deathRecipient; state = "ready"
                }
            }
            override fun onServiceDisconnected(name: ComponentName) { if (synchronized(this@KeecoShizukuClient) { epoch == current }) invalidate("disconnected") }
            override fun onBindingDied(name: ComponentName) { onServiceDisconnected(name) }
            override fun onNullBinding(name: ComponentName) { onServiceDisconnected(name) }
        }
        synchronized(this) {
            if (epoch != current || closed) return
            connection = conn
            // Retain before Binder dispatch: even a thrown bind may have reached the server.
            releases.retain(OwnedBinding(args, conn))
        }
        Shizuku.bindUserService(args, conn)
    }
    @Synchronized fun submit(raw: String): Long {
        check(!closed && foreground && state == "ready") { "unavailable" }
        require(raw.toByteArray(Charsets.UTF_8).size <= 65536)
        val request = JSONObject(raw)
        val readOnly = request.getString("operation") == "query"
        require(request.getString("incarnation") == epoch)
        if (readOnly) require(access.foreground && request.length() == 4 && raw.toByteArray(Charsets.UTF_8).size <= 8192)
        else require(screenEnabled() && request.getString("operation") in setOf("open", "observe", "human-observe", "close"))
        if (!readOnly && windowSupported && request.getString("operation") !in setOf("open", "close"))
            check(KeecoDeviceExecutionWindow.active()) { "execution_window_expired" }
        val timeout = if (readOnly) request.getLong("timeoutMs") else 5000L
        require(timeout in 1..5000)
        check(pending.size + events.size < 8) { "busy" }
        val handle = ++sequence
        val current = epoch
        val target = service ?: error("unavailable")
        val capturedSecret = secret
        val deadline = SystemClock.elapsedRealtime() + timeout
        val query = if (readOnly) request.getJSONObject("query").toString() else raw
        pending[handle] = Pending(current, deadline)
        try {
            queries.execute {
                try {
                    if (!freshGrant()) { invalidate("revoked"); return@execute }
                    val live = synchronized(this) { epoch == current && foreground && pending.containsKey(handle) }
                    if (!live) return@execute
                    if (!readOnly && windowSupported && request.getString("operation") == "open") {
                        val next = request.getJSONObject("binding")
                        synchronized(this) {
                            check(screenBinding == null)
                            // The trusted resource authority admits a new open only after old resources close.
                            retiredWindows.clear()
                            screenBinding = next; screenClosed = false
                        }
                        KeecoDeviceExecutionWindow.begin(context, next.getString("activationId"), "KeeCo 验收") {
                            val endpoint = target.asBinder()
                            val stopped: () -> Boolean = { !endpoint.isBinderAlive }
                            invalidate("disconnected")
                            stopped
                        }.get(3, TimeUnit.SECONDS)
                    }
                    // Serialize service transactions; sequence order is part of the private protocol.
                    val result = synchronized(target) {
                        if (!freshGrant()) { invalidate("revoked"); return@execute }
                        if (!synchronized(this) { epoch == current && foreground && pending.containsKey(handle) && SystemClock.elapsedRealtime() < deadline }) return@execute
                        if (readOnly) target.query(capturedSecret, wireSequence.incrementAndGet(), deadline, query)
                        else target.execute(capturedSecret, wireSequence.incrementAndGet(), deadline, query)
                    }
                    if (!freshGrant()) { invalidate("revoked"); return@execute }
                    require(result.toByteArray(Charsets.UTF_8).size <= 32768)
                    val value = JSONObject(result)
                    if (!readOnly && request.getString("operation") == "close" && value.optBoolean("cleanedUp"))
                        synchronized(this) { screenClosed = true }
                    if (!readOnly && value.optString("kind") == "device-frame") {
                        val fd = synchronized(target) { target.frame(capturedSecret, wireSequence.incrementAndGet(), deadline, value.getString("frameRef")) }
                        frameReads[handle] = fd
                        try {
                            val received = BoundedFrameInput.read(fd, value.getInt("byteSize"), deadline) {
                                synchronized(this) { epoch == current && foreground && pending.containsKey(handle) }
                            }
                            if (!freshGrant()) { invalidate("revoked"); return@execute }
                            synchronized(this) {
                                if (epoch != current || !pending.containsKey(handle)) return@execute
                                frame = Frame(handle, current, SystemClock.elapsedRealtime() + 5000, received.bytes)
                            }
                            value.put("frameHandle", handle).put("sha256", received.sha256)
                        } finally { frameReads.remove(handle); try { fd.close() } catch (_: Exception) {} }
                    }
                    complete(handle, value, null)
                } catch (_: SecurityException) { invalidate("revoked") }
                catch (_: Exception) {
                    complete(handle, null, "unavailable")
                    if (!readOnly && request.getString("operation") == "open") invalidate("disconnected")
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { pending.remove(handle); throw IllegalStateException("busy") }
        return handle
    }
    // A screen-control window may keep Binder alive in the background. Its lease never
    // extends the person's consent for a settings change across a pause.
    private var settingsGeneration = 0L
    override val session: String? get() = synchronized(this) {
        if (!closed && !invalidating && access.foreground && state == "ready" && service != null)
            "$epoch:$settingsGeneration" else null
    }
    /** Blocks on Binder; never call it on the main thread. */
    override fun write(session: String, key: String, value: Boolean, beforeWrite: () -> Unit): Boolean {
        val target = synchronized(this) {
            if (this.session != session) return false
            service ?: return false
        }
        return synchronized(target) {
            if (!freshGrant()) { invalidate("revoked"); return false }
            val capturedSecret = synchronized(this) {
                if (this.session != session || service !== target) return false
                secret
            }
            beforeWrite()
            if (this.session != session) return false
            try { target.setting(capturedSecret, wireSequence.incrementAndGet(), SystemClock.elapsedRealtime() + 5000, key, value) }
            catch (_: SecurityException) { invalidate("revoked"); false }
            catch (_: Exception) { false }
        }
    }
    private fun complete(handle: Long, value: JSONObject?, error: String?) {
        synchronized(this) {
            val call = pending.remove(handle) ?: return
            val code = error ?: if (call.epoch != epoch || !foreground || SystemClock.elapsedRealtime() >= call.deadline) "stale" else null
            events.addLast(JSONObject().put("kind", if (code == null) "result" else "error")
                .put("handle", handle).put("incarnation", call.epoch)
                .apply { if (code == null) put("value", value) else put("code", code) }.toString())
        }
        wake()
    }
    @Synchronized fun cancel(handle: Long) {
        pending.remove(handle) // Suppression, not OS stop evidence.
        if (frame?.handle == handle) frame = null
        try { frameReads.remove(handle)?.close() } catch (_: Exception) {}
    }
    @Synchronized fun readFrame(handle: Long, offset: Int): String {
        val current = frame ?: error("frame_missing")
        check(!closed && foreground && current.handle == handle && current.epoch == epoch && SystemClock.elapsedRealtime() < current.expires)
        return android.util.Base64.encodeToString(current.bytes.copyChunk(offset), android.util.Base64.NO_WRAP)
    }
    @Synchronized fun releaseFrame(handle: Long) { if (frame?.handle == handle) frame = null }
    @Synchronized fun hasEvents(): Boolean = events.isNotEmpty()
    @Synchronized fun drain(): String = JSONArray().also { while (events.isNotEmpty()) it.put(events.removeFirst()) }.toString()
    private fun invalidate(next: String, preservePermissionRequest: Boolean = false) {
        synchronized(this) { if (invalidating) return; invalidating = true }
        try {
        KeecoDeviceExecutionWindow.stop()
        synchronized(this) {
            val previous = screenBinding
            val endpoint = service?.asBinder()
            if (previous != null && endpoint != null && retiredWindows.size < 8)
                retiredWindows[previous.getString("activationId")] = RetiredWindow(previous, endpoint)
            screenBinding = null
            if (closed && next != "closed") return
            if (!preservePermissionRequest) access.disconnect()
            watch?.cancel(false); watch = null
            state = next; epoch = nonce()
            frame = null
            frameReads.values.forEach { try { it.close() } catch (_: Exception) {} }; frameReads.clear()
            binding = null; connection = null
            try { serviceDeath?.let { service?.asBinder()?.unlinkToDeath(it, 0) } } catch (_: Exception) { }
            serviceDeath = null; service = null; owner = null; secret = ""
            pending.keys.toList().forEach { complete(it, null, if (next == "revoked") "revoked" else "interrupted") }
            // Never deliver results queued before revocation/disconnection.
            val old = events.toList(); events.clear()
            old.forEach { raw -> events.addLast(JSONObject(raw).removeValue().put("kind", "error").put("code", if (next == "revoked") "revoked" else "interrupted").toString()) }
        }
        retryReleases()
        wake()
        } finally { synchronized(this) { invalidating = false } }
    }
    private fun JSONObject.removeValue(): JSONObject { remove("value"); return this }
    private fun retryReleases() {
        for (owned in releases.claim()) {
            try {
                worker.execute {
                    var released = false
                    try { Shizuku.unbindUserService(owned.args, owned.connection, true); released = true }
                    catch (_: Exception) { /* retain the original handle for explicit retry */ }
                    finally {
                        releases.finish(owned, released)
                        synchronized(this) { if (closed && releases.isEmpty()) worker.shutdown() }
                    }
                }
            } catch (_: java.util.concurrent.RejectedExecutionException) { releases.finish(owned, false) }
        }
    }
    fun close() {
        synchronized(this) { closed = true }
        invalidate("closed") // Retrying close retries the same retained service handles.
        Shizuku.removeBinderReceivedListener(received); Shizuku.removeBinderDeadListener(dead)
        Shizuku.removeRequestPermissionResultListener(permission)
        app.unregisterActivityLifecycleCallbacks(this)
        monitor.shutdownNow(); queries.shutdownNow()
        synchronized(this) { if (releases.isEmpty()) worker.shutdown() }
    }
    fun isReleased(): Boolean = releases.isEmpty() && worker.isTerminated && queries.isTerminated && monitor.isTerminated
    override fun onActivityResumed(activity: Activity) {
        if (!ac.cn.tlaic.keeco.trusted.KeecoDeviceExecutionForeground.eligible(activity)) return onActivityPaused(activity)
        synchronized(this) { access.resume()?.let { ready -> if (!closed) enqueue { bind(ready) } } }
    }
    override fun onActivityPaused(activity: Activity) {
        synchronized(this) { settingsGeneration++; access.pause() }
        if (!KeecoDeviceExecutionWindow.active()) invalidate("disconnected", preservePermissionRequest = true)
    }
    override fun onActivityCreated(activity: Activity, saved: Bundle?) {}
    override fun onActivityStarted(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, out: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}
    companion object { private val requestCodes = java.util.concurrent.atomic.AtomicInteger(0x4b430000) }
}
