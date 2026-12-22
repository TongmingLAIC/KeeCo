package ac.cn.tlaic.keeco

import android.app.KeyguardManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import org.json.JSONObject

/** Short-lived process-local capabilities. A new login cannot complete a previous login's sheet. */
internal object KeecoNativeSessions {
    const val WIFI = "wifiSetup"
    const val BLE = "ble"
    const val NFC = "nfcTag"
    const val POLICY = "devicePolicy"
    const val MAGNIFIER = "magnifier"
    const val POLICY_EXPIRED = "policy_session_expired"
    const val MAGNIFIER_EXPIRED = "magnifier_session_expired"
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private class Lease(
        val issuer: Any, val account: String, val invalidate: () -> Unit,
        var expires: Long = 0, var deadline: Long = 0
    ) {
        fun live() = System.currentTimeMillis() < expires && SystemClock.elapsedRealtime() < deadline
    }
    private val current = mutableMapOf<String, Lease>()

    fun plugin(action: String) = when (action) {
        in KeecoWifiSetup.actions -> WIFI
        "ble.status", "ble.battery" -> BLE
        in KeecoNfcTag.actions -> NFC
        in KeecoDevicePolicy.actions -> POLICY
        in KeecoMagnifierService.actions -> MAGNIFIER
        else -> null
    }
    fun expired(plugin: String) = when (plugin) {
        WIFI -> "wifi_session_expired"
        BLE -> "ble_session_expired"
        NFC -> "nfc_session_expired"
        POLICY -> POLICY_EXPIRED
        MAGNIFIER -> MAGNIFIER_EXPIRED
        else -> error("plugin")
    }

    @Synchronized fun update(issuer: Any, plugin: String, input: JSONObject, invalidate: () -> Unit = {}) {
        require(plugin in setOf(POLICY, MAGNIFIER, WIFI, BLE, NFC))
        val account = (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
        val until = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        val now = System.currentTimeMillis()
        if (account == null || until <= now || until > 8640000000000000L) return revoke(issuer, plugin)
        val lease = current[plugin]?.takeIf { it.issuer === issuer && it.account == account && it.live() }
            ?: Lease(issuer, account, invalidate).also {
                current[plugin]?.let { old -> revoke(old.issuer, plugin) }
                current[plugin] = it
            }
        lease.expires = until
        lease.deadline = SystemClock.elapsedRealtime() + (until - now)
        main.removeCallbacksAndMessages(lease)
        schedule(plugin, lease)
    }

    private fun schedule(plugin: String, lease: Lease) {
        val remaining = minOf(lease.expires - System.currentTimeMillis(), lease.deadline - SystemClock.elapsedRealtime())
        main.postAtTime({
            synchronized(this) {
                if (current[plugin] === lease) {
                    if (lease.live()) schedule(plugin, lease) else revoke(lease.issuer, plugin)
                }
            }
        }, lease, SystemClock.uptimeMillis() + remaining.coerceIn(1L, 60000L))
    }

    @Synchronized fun revoke(issuer: Any, plugin: String? = null) {
        if (plugin == null) {
            revoke(issuer, WIFI)
            revoke(issuer, BLE)
            revoke(issuer, NFC)
            revoke(issuer, MAGNIFIER)
            revoke(issuer, POLICY)
            return
        }
        val lease = current[plugin]?.takeIf { it.issuer === issuer } ?: return
        current.remove(plugin)
        main.removeCallbacksAndMessages(lease)
        main.post(lease.invalidate)
        if (plugin == MAGNIFIER) main.post { KeecoMagnifierService.sessionChanged() }
    }

    @Synchronized fun ticket(issuer: Any, plugin: String, account: String): Any? =
        current[plugin]?.takeIf { it.issuer === issuer && it.account == account && it.live() }

    @Synchronized fun valid(plugin: String, ticket: Any?): Boolean =
        ticket is Lease && current[plugin] === ticket && ticket.live()

    @Synchronized fun valid(task: KeecoSystemTask): Boolean {
        val plugin = plugin(task.action) ?: return false
        val lease = task.jobTicket as? Lease ?: return false
        return task.active && valid(plugin, lease) && lease.account == task.account
    }

    @Synchronized fun <T> guarded(task: KeecoSystemTask, operation: () -> T): T {
        val plugin = requireNotNull(plugin(task.action))
        if (!valid(task)) throw KeecoDeviceData.Refused(expired(plugin))
        if (Looper.myLooper() != Looper.getMainLooper() ||
            !task.host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) ||
            task.host.getSystemService(KeyguardManager::class.java)?.isDeviceLocked != false)
            throw KeecoDeviceData.Refused("foreground_required")
        return operation()
    }
}
