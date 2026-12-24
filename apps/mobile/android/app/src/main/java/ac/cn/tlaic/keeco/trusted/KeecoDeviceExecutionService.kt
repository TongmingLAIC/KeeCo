package ac.cn.tlaic.keeco.trusted

import ac.cn.tlaic.keeco.MainActivity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.util.concurrent.CompletableFuture

/** Explicit, non-renewable 120 s window. Its lease mirrors the original trusted resource binding. */
internal object KeecoDeviceExecutionWindow {
    const val CHANNEL = "keeco-device-execution"
    const val NOTIFICATION = 47031
    const val STOP = "ac.cn.tlaic.keeco.DEVICE_EXECUTION_STOP"
    private val main = Handler(Looper.getMainLooper())
    private class Window(val context: Context, val key: String, val label: String,
        val requestStop: () -> (() -> Boolean)) {
        val started = SystemClock.elapsedRealtime()
        val lease = DeviceExecutionLease(key, started)
        val ready = CompletableFuture<Unit>()
        @Volatile var stopping = false
        @Volatile var stopAt = 0L
        @Volatile var stopped: (() -> Boolean)? = null
    }
    @Volatile private var current: Window? = null
    private var service = java.lang.ref.WeakReference<Service>(null)
    fun active(key: String? = null): Boolean {
        val window = current ?: return false
        return !window.stopping && (key == null || key == window.key) && window.lease.valid(window.key, SystemClock.elapsedRealtime())
    }
    fun pending(): Boolean {
        val window = current ?: return false
        if (window.stopping && window.stopped?.invoke() == true) { finish(window.key); return false }
        return true
    }
    @Synchronized fun begin(context: Context, key: String, label: String, stop: () -> (() -> Boolean)): CompletableFuture<Unit> {
        if (Build.VERSION.SDK_INT != 31) throw IllegalStateException("device_window_not_available")
        check(KeecoDeviceExecutionForeground.resumed && current == null) { "device_window_not_available" }
        check(NotificationManagerCompat.from(context).areNotificationsEnabled()) { "device_stop_notification_required" }
        val app = context.applicationContext
        val manager = app.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "设备操作", NotificationManager.IMPORTANCE_LOW))
        check(manager.getNotificationChannel(CHANNEL).importance != NotificationManager.IMPORTANCE_NONE) { "device_stop_notification_required" }
        val window = Window(app, key, label.take(128), stop)
        current = window
        try { app.startForegroundService(Intent(app, KeecoDeviceExecutionService::class.java)) }
        catch (error: Exception) { current = null; window.lease.stop(); window.ready.completeExceptionally(error); throw error }
        main.post { watch(window) }
        return window.ready
    }
    @Synchronized fun renew(key: String, fence: Long) {
        val window = current ?: error("device_window_missing")
        check(!window.stopping)
        window.lease.renew(key, fence, SystemClock.elapsedRealtime())
    }
    private fun notification(window: Window, stopping: Boolean = false, unknown: Boolean = false): Notification {
        val context = window.context
        val back = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val key = window.key
        val stop = PendingIntent.getService(context, 0, Intent(context, KeecoDeviceExecutionService::class.java)
            .setAction(STOP).setData(android.net.Uri.parse("keeco-device-window://stop/$key")).putExtra("windowKey", key),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return NotificationCompat.Builder(context, CHANNEL).setSmallIcon(android.R.drawable.ic_menu_view)
            .setContentTitle(if (unknown) "停止未确认" else if (stopping) "正在停止设备操作" else "正在操作 ${window.label}")
            .setContentIntent(back).setOnlyAlertOnce(true).setOngoing(!unknown)
            .addAction(0, "停止", stop).build()
    }
    fun started(service: Service): String? {
        if (Build.VERSION.SDK_INT != 31) { service.stopSelf(); return null }
        val window = current ?: run { service.stopSelf(); return null }
        if (window.stopping) { service.stopSelf(); return null }
        this.service = java.lang.ref.WeakReference(service)
        try {
            service.startForeground(NOTIFICATION, notification(window), 0)
            window.ready.complete(Unit)
        } catch (error: Exception) { window.ready.completeExceptionally(error); stop(); service.stopSelf() }
        return window.key
    }
    fun stop(expectedKey: String? = null) {
        val window = synchronized(this) {
            val held = current ?: return
            if (expectedKey != null && expectedKey != held.key) return
            if (held.stopping) return
            held.stopping = true; held.stopAt = SystemClock.elapsedRealtime(); held.lease.stop()
            held
        }
        window.stopped = try { window.requestStop() } catch (_: Exception) { { false } }
        window.ready.completeExceptionally(IllegalStateException("device_window_stopped"))
        updateNotification(window, false)
        if (!KeecoDeviceExecutionForeground.resumed) TrustedHostHolder.requestPause()
    }
    fun finish(key: String) {
        val window = synchronized(this) {
            val held = current ?: return
            check(held.key == key) { "device_window_changed" }
            held.lease.stop(); current = null; held
        }
        window.context.stopService(Intent(window.context, KeecoDeviceExecutionService::class.java))
        window.context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION)
        if (!KeecoDeviceExecutionForeground.resumed) TrustedHostHolder.requestPause()
    }
    @Synchronized private fun updateNotification(window: Window, unknown: Boolean) {
        if (current !== window) return
        window.context.getSystemService(NotificationManager::class.java)
            .notify(NOTIFICATION, notification(window, stopping = true, unknown = unknown))
    }
    private fun watch(window: Window) {
        if (current !== window) return
        val now = SystemClock.elapsedRealtime()
        if (!window.stopping && (!active(window.key) ||
            !NotificationManagerCompat.from(window.context).areNotificationsEnabled() ||
            window.context.getSystemService(android.app.KeyguardManager::class.java).isDeviceLocked ||
            !window.context.getSystemService(android.os.PowerManager::class.java).isInteractive)) stop()
        if (window.stopping) {
            if (window.stopped?.invoke() == true) { finish(window.key); return }
            if (now - window.stopAt >= 2000) updateNotification(window, true)
            // The original resource remains quarantined if the endpoint has not died.
            // Never extend the foreground service past the user's bounded window.
            if (now - window.started >= 120000) {
                service.get()?.let { it.stopForeground(Service.STOP_FOREGROUND_DETACH); it.stopSelf() }
                // Retain unresolved debt; a future foreground reconciliation may check it.
                return
            }
        }
        main.postDelayed({ watch(window) }, if (window.stopping) 200 else 1000)
    }
}

class KeecoDeviceExecutionService : Service() {
    private var windowKey: String? = null
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            KeecoDeviceExecutionWindow.STOP -> intent.getStringExtra("windowKey")?.let { KeecoDeviceExecutionWindow.stop(it) }
            else -> windowKey = KeecoDeviceExecutionWindow.started(this)
        }
        return START_NOT_STICKY
    }
    override fun onTaskRemoved(rootIntent: Intent?) { windowKey?.let { KeecoDeviceExecutionWindow.stop(it) } }
    override fun onTimeout(startId: Int) { windowKey?.let { KeecoDeviceExecutionWindow.stop(it) }; stopForeground(STOP_FOREGROUND_DETACH); stopSelf() }
    override fun onTimeout(startId: Int, fgsType: Int) { onTimeout(startId) }
    override fun onDestroy() { windowKey?.let { KeecoDeviceExecutionWindow.stop(it) }; super.onDestroy() }
}
