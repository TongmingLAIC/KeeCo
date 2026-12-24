package ac.cn.tlaic.keeco

import android.Manifest
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** A system grant outlives the trusted host's subscriptions. Neither a service restart nor a
 * previous owner's saved app list authorizes collecting for a new session. */
class KeecoNotificationListener : NotificationListenerService() {
    private data class Scope(val issuer: Any, val owner: String, val sms: Boolean?, val calls: Boolean, val apps: Set<String>)
    internal class Ticket(
        val generation: Any, val grants: Map<String, String>, val expiresAt: Long, val deadline: Long
    ) {
        fun remaining() = minOf(expiresAt - System.currentTimeMillis(), deadline - SystemClock.elapsedRealtime())
    }

    companion object {
        private val main = Handler(Looper.getMainLooper())
        private val kept = ArrayDeque<JSONObject>()
        private val receipts = mutableMapOf<Ticket, JSONObject>()
        private var connected: KeecoNotificationListener? = null
        private val grants = mutableMapOf<String, String>()
        private var scope: Scope? = null
        private var active: Ticket? = null
        private var subscribedAt: Long? = null
        private var rebindAt = 0L
        private val expire = object : Runnable {
            override fun run() {
                synchronized(kept) {
                    val left = active?.remaining() ?: return
                    if (left <= 0) invalidate() else main.postDelayed(this, left.coerceAtMost(60_000))
                }
            }
        }

        private fun component(context: Context) = ComponentName(context, KeecoNotificationListener::class.java)

        internal fun granted(context: Context): Boolean = runCatching {
            val service = component(context)
            if (Build.VERSION.SDK_INT >= 27)
                context.getSystemService(NotificationManager::class.java).isNotificationListenerAccessGranted(service)
            else Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
                ?.split(':')?.any { ComponentName.unflattenFromString(it) == service } == true
        }.getOrDefault(false)

        private fun ready(context: Context): KeecoNotificationListener? {
            if (!granted(context)) {
                disconnect()
                return null
            }
            if (connected == null && SystemClock.elapsedRealtime() >= rebindAt) {
                rebindAt = SystemClock.elapsedRealtime() + 3000
                runCatching { NotificationListenerService.requestRebind(component(context)) }
            }
            return connected
        }

        internal fun connect(context: Context): KeecoNotificationListener {
            val deadline = SystemClock.elapsedRealtime() + 3000
            do {
                synchronized(kept) { ready(context)?.let { return it } }
                if (!granted(context)) throw KeecoDeviceData.Refused("permission_denied")
                SystemClock.sleep(100)
            } while (SystemClock.elapsedRealtime() < deadline)
            error("listener")
        }

        private fun disconnect() {
            connected = null
            forgetGrant("notifications")
            subscribedAt = null
            kept.clear()
        }

        private fun forgetGrant(source: String) {
            if (grants.remove(source) != null) receipts.values.forEach { it.remove(source) }
        }

        private fun grant(context: Context, source: String): String? {
            val available = when (source) {
                "sms" -> context.checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
                "calls" -> context.checkSelfPermission(Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED
                "notifications" -> ready(context) != null
                else -> false
            }
            if (!available) {
                forgetGrant(source)
                return null
            }
            return grants.getOrPut(source) { UUID.randomUUID().toString() }
        }

        internal fun listenerGrant(context: Context) = synchronized(kept) { grant(context, "notifications") }

        internal fun grants(context: Context?) = synchronized(kept) {
            if (context == null) return@synchronized JSONObject()
            for (source in listOf("sms", "calls", "notifications")) grant(context, source)
            JSONObject(grants)
        }

        internal fun discardLegacy(context: Context) {
            val store = context.getSharedPreferences("keeco-device-signals", Context.MODE_PRIVATE)
            if (store.contains("apps")) store.edit { remove("apps") }
        }

        private fun invalidate() {
            main.removeCallbacks(expire)
            receipts.clear()
            scope = null
            active = null
            subscribedAt = null
            kept.clear()
        }

        internal fun close(issuer: Any) = synchronized(kept) {
            if (scope?.issuer === issuer) invalidate()
        }

        internal fun clear(context: Context) = synchronized(kept) {
            invalidate()
            discardLegacy(context)
        }

        internal fun begin(context: Context, issuer: Any, envelope: JSONObject): Ticket = synchronized(kept) {
            val input = envelope.getJSONObject("input")
            val empty = input.length() == 0
            val owner = envelope.opt("accountScope") as? String
            val raw = envelope.opt("expiresAt")
            val until = when {
                empty -> System.currentTimeMillis() + 60_000
                raw is Long || raw is Int -> (raw as Number).toLong()
                else -> 0L
            }
            val now = System.currentTimeMillis()
            if (until <= now || (!empty && (owner.isNullOrBlank() || owner.length > 256)) ||
                input.keys().asSequence().any { it !in setOf("notifications", "sms", "calls") })
                throw KeecoDeviceData.Refused("invalid_request")
            val apps = if (input.has("notifications"))
                KeecoDeviceData.packages(input.getJSONObject("notifications").getJSONArray("apps")) else emptySet()
            val next = Scope(issuer, owner.orEmpty(), input.optJSONObject("sms")?.optBoolean("serviceOnly"), input.has("calls"), apps)
            val previous = active
            if (empty || scope != next || previous == null || previous.remaining() <= 0 || until < previous.expiresAt)
                invalidate()
            val deadline = SystemClock.elapsedRealtime() + (until - now)
            val os = input.keys().asSequence().mapNotNull { key -> grant(context, key)?.let { key to it } }.toMap()
            val ticket = Ticket(active?.generation ?: Any(), os, until,
                if (active?.expiresAt == until) minOf(checkNotNull(active).deadline, deadline) else deadline)
            scope = next
            active = ticket
            main.removeCallbacks(expire)
            expire.run()
            ticket
        }

        internal fun current(ticket: Ticket) = synchronized(kept) {
            if ((active?.remaining() ?: 1) <= 0) invalidate()
            ticket.generation === active?.generation && ticket.remaining() > 0
        }

        internal fun authorized(context: Context, ticket: Ticket, source: String) = synchronized(kept) {
            current(ticket) && grant(context, source)?.let { it == ticket.grants[source] } == true
        }

        // The system can revoke access after collection but before the host polls.
        internal fun complete(context: Context, ticket: Ticket, data: JSONObject) = synchronized(kept) {
            check(current(ticket))
            for (source in listOf("sms", "calls", "notifications")) {
                if (!authorized(context, ticket, source)) data.remove(source)
            }
            receipts[ticket] = data
        }

        internal fun receipt(ticket: Ticket): JSONObject = synchronized(kept) {
            val data = receipts[ticket]
            JSONObject().apply {
                for (key in listOf("sms", "calls", "notifications")) put(key, data?.optJSONArray(key) ?: JSONArray())
            }
        }

        internal fun release(ticket: Ticket) {
            synchronized(kept) { receipts.remove(ticket) }
        }

        internal fun pull(context: Context, ticket: Ticket): JSONArray = synchronized(kept) {
            check(current(ticket))
            if (scope?.apps.isNullOrEmpty() || !authorized(context, ticket, "notifications"))
                return@synchronized JSONArray()
            if (subscribedAt == null) subscribedAt = System.currentTimeMillis()
            JSONArray().also { while (it.length() < 100 && kept.isNotEmpty()) it.put(kept.removeFirst()) }
        }
    }

    override fun onCreate() {
        super.onCreate()
        discardLegacy(this)
    }

    override fun onListenerConnected() {
        synchronized(kept) {
            disconnect()
            if (granted(this)) connected = this
        }
    }

    override fun onListenerDisconnected() {
        synchronized(kept) { if (connected === this) disconnect() }
    }

    override fun onDestroy() {
        synchronized(kept) { if (connected === this) disconnect() }
        super.onDestroy()
    }

    override fun onNotificationPosted(item: StatusBarNotification) {
        synchronized(kept) {
            val ticket = active ?: return
            val since = subscribedAt ?: return
            if (connected !== this || !authorized(this, ticket, "notifications") ||
                item.postTime < since || item.packageName !in scope?.apps.orEmpty() || !KeecoDeviceData.shown(this, item)) return
            val record = KeecoDeviceData.notificationRecord(this, item)
            kept.removeAll { it.getString("ref") == record.getString("ref") }
            if (kept.size >= 200) kept.removeFirst()
            kept.addLast(record)
        }
    }
}
