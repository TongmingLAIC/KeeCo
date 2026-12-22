package ac.cn.tlaic.keeco

import android.app.role.RoleManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.telephony.TelephonyManager
import androidx.annotation.RequiresApi
import org.json.JSONObject
import java.util.UUID

internal object KeecoCallScreening {
    val actions = setOf("screening.status", "screening.request", "screening.settings", "screening.save", "screening.remove")
    private class Lease(val issuer: Any, val owner: String, var expires: Long)
    private var session: Lease? = null
    private val main by lazy { Handler(Looper.getMainLooper()) }

    @RequiresApi(29)
    fun supported(app: Context): Boolean {
        val feature = if (Build.VERSION.SDK_INT >= 33) PackageManager.FEATURE_TELEPHONY_CALLING
            else PackageManager.FEATURE_TELEPHONY
        return app.packageManager.hasSystemFeature(feature) &&
            app.getSystemService(RoleManager::class.java).isRoleAvailable(RoleManager.ROLE_CALL_SCREENING)
    }

    @RequiresApi(29)
    private fun held(app: Context) = app.getSystemService(RoleManager::class.java)
        .isRoleHeld(RoleManager.ROLE_CALL_SCREENING)

    private fun owner(account: String) = KeecoJobLedger.digest(account.toByteArray())
    private fun expired(): Nothing = throw KeecoDeviceData.Refused("screening_session_expired")
    private fun unavailable(): Nothing = throw KeecoDeviceData.Refused("screening_unavailable")

    @Synchronized fun close(issuer: Any) {
        if (session?.issuer === issuer) {
            main.removeCallbacksAndMessages(session)
            session = null
        }
    }

    @Synchronized fun revoke(app: Context, issuer: Any) {
        if (session?.issuer?.let { it !== issuer } == true) return
        session?.let { main.removeCallbacksAndMessages(it) }
        session = null
        KeecoCallScreeningStore(app).erase()
    }

    @Synchronized fun update(app: Context, issuer: Any, input: JSONObject) {
        val scope = (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
        val expires = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        val now = System.currentTimeMillis()
        if (scope == null || expires <= now) return revoke(app, issuer)
        val key = owner(scope)
        val store = KeecoCallScreeningStore(app)
        val prior = store.read()
        if (prior != null) {
            if (prior.owner != key || prior.expires <= now) store.erase()
            else if (prior.expires != expires) store.write(prior.copy(expires = expires))
        }
        val existing = session
        if (existing != null) main.removeCallbacksAndMessages(existing)
        val lease = existing?.takeIf { it.issuer === issuer && it.owner == key && it.expires > now }
            ?: Lease(issuer, key, expires)
        lease.expires = expires
        session = lease
        scheduleExpiry(app.applicationContext, lease)
    }

    private fun scheduleExpiry(app: Context, lease: Lease) {
        main.postAtTime({
            synchronized(this) {
                if (session !== lease) return@synchronized
                if (lease.expires <= System.currentTimeMillis()) revoke(app, lease.issuer)
                else scheduleExpiry(app, lease)
            }
        }, lease, android.os.SystemClock.uptimeMillis() +
            (lease.expires - System.currentTimeMillis()).coerceIn(1L, 86_400_000L))
    }

    @Synchronized fun ticket(issuer: Any, account: String): Any? = session?.takeIf {
        it.issuer === issuer && it.owner == owner(account) && it.expires > System.currentTimeMillis()
    }
    fun valid(issuer: Any, account: String, token: Any?) = token != null && token === ticket(issuer, account)
    @Synchronized private fun requireLease(task: KeecoSystemTask) = session?.takeIf {
        task.active && task.jobTicket === it && it.owner == owner(task.account) && it.expires > System.currentTimeMillis()
    } ?: expired()

    private fun data(store: KeecoCallScreeningStore, lease: Lease): KeecoCallScreeningRules {
        val row = store.read() ?: return KeecoCallScreeningRules()
        if (row.owner != lease.owner || row.expires != lease.expires) expired()
        return row.data
    }

    @RequiresApi(29)
    private fun safe(app: Context, number: String): Boolean = KeecoScreeningRule.validNumber(number) &&
        runCatching { !app.getSystemService(TelephonyManager::class.java).isEmergencyNumber(number) }.getOrDefault(false)

    @RequiresApi(29)
    @Synchronized fun screen(app: Context, number: String, respond: (String) -> Boolean) {
        if (!safe(app, number)) return
        val store = KeecoCallScreeningStore(app)
        val row = store.read() ?: return
        val now = System.currentTimeMillis()
        if (row.expires <= now) return store.erase()
        val active = session
        if (active != null && (active.owner != row.owner || active.expires != row.expires)) return
        val rule = row.data.rules.singleOrNull { it.number == number } ?: return
        if (!held(app) || row.expires <= System.currentTimeMillis()) return
        // A successful handoff says which policy matched. Telecom owns the actual call outcome.
        if (respond(rule.decision)) store.write(row.copy(data = row.data.hit(rule, KeecoJobLedger.stamp(now))))
    }

    @RequiresApi(29)
    @Synchronized private fun status(task: KeecoSystemTask): JSONObject {
        val result = data(KeecoCallScreeningStore(task.host), requireLease(task)).json()
        KeecoDeviceSignals.communicationSignalsPaused(task.host)
        return result.put("held", held(task.host))
    }

    private fun decision(value: String) = when (value) {
        "reject" -> "拒接"
        "silence" -> "静音"
        else -> "标记并放行"
    }

    @RequiresApi(29)
    private fun edit(task: KeecoSystemTask, confirm: (String, String, () -> Unit) -> Unit) {
        val remove = task.action == "screening.remove"
        val input = task.input
        val ref = if (input.has("ref")) input.getString("ref") else null
        val store = KeecoCallScreeningStore(task.host)
        val current = synchronized(this) { data(store, requireLease(task)) }
        val old = ref?.let { current.rule(it) }
        val change = if (remove) old ?: unavailable() else {
            val proposed = KeecoScreeningRule(UUID.randomUUID().toString().replace("-", ""),
                input.getString("number"), input.getString("label"), input.getString("decision"))
            if (!held(task.host) || !safe(task.host, proposed.number)) unavailable()
            current.save(ref, proposed)
            proposed
        }
        task.review = KeecoRecordChange.Review(change.number, buildList {
            if (!remove && old != null) add(KeecoRecordChange.Field("原规则", old.label + " · " + decision(old.decision)))
            add(KeecoRecordChange.Field("标签", change.label))
            add(KeecoRecordChange.Field("匹配时", decision(change.decision), true))
        })
        val hint = if (remove) "删除后不再按此规则处理来电，同时移除相关命中记录。系统通话记录不会改变。"
            else "仅当系统提供的来电号码完全一致时生效。未匹配的来电会放行，系统通话记录保留。"
        confirm(if (remove) "删除来电规则" else "保存来电规则", hint) {
            task.guard {
                val result = synchronized(this) {
                    val lease = requireLease(task)
                    val latest = data(store, lease)
                    val changed = if (remove) latest.remove(change.ref) else {
                        if (!held(task.host) || !safe(task.host, change.number)) unavailable()
                        latest.save(ref, change)
                    }
                    requireLease(task)
                    store.write(KeecoCallScreeningStore.State(lease.owner, lease.expires, changed))
                    status(task)
                }
                task.data(result)
            }
        }
    }

    @RequiresApi(29)
    fun perform(task: KeecoSystemTask, confirm: (String, String, () -> Unit) -> Unit) {
        requireLease(task)
        val host = task.host
        when (task.action) {
            "screening.request" -> {
                if (held(host)) return task.data(status(task))
                KeecoDeviceSignals.communicationSignalsPaused(host)
                val request = host.getSystemService(RoleManager::class.java)
                    .createRequestRoleIntent(RoleManager.ROLE_CALL_SCREENING)
                task.activity(request) {
                    val data = status(task)
                    if (data.getBoolean("held")) task.data(data) else unavailable()
                }
            }
            "screening.settings" -> {
                KeecoDeviceSignals.communicationSignalsPaused(host)
                val intent = Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)
                val info = host.packageManager.resolveActivity(intent, PackageManager.MATCH_SYSTEM_ONLY or
                    PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo ?: unavailable()
                host.startActivity(intent.setClassName(info.packageName, info.name))
                task.finish("opened")
            }
            "screening.status" -> task.data(status(task))
            "screening.save", "screening.remove" -> edit(task, confirm)
        }
    }
}
