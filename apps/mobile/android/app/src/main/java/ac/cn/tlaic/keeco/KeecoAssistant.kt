package ac.cn.tlaic.keeco

import android.app.KeyguardManager
import android.app.role.RoleManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.core.content.edit
import org.json.JSONObject

internal object KeecoAssistant {
    val actions = setOf("assistant.status", "assistant.request", "assistant.settings", "assistant.take")
    private class Permit(val owner: String, var expires: Long, var issuer: Any?)
    private class Draft(val text: String?) {
        val expires = SystemClock.elapsedRealtime() + 120_000L
        var claimed: KeecoSystemTask? = null
    }

    private var permit: Permit? = null
    private var draft: Draft? = null
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private val expiry = Runnable { synchronized(this) { prune() } }
    private var closePreview: (() -> Unit)? = null

    fun supported(app: Context): Boolean = Build.VERSION.SDK_INT >= 29 && runCatching {
        app.getSystemService(RoleManager::class.java).isRoleAvailable(RoleManager.ROLE_ASSISTANT)
    }.getOrDefault(false)

    private fun held(app: Context): Boolean = Build.VERSION.SDK_INT >= 29 && runCatching {
        app.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_ASSISTANT) &&
            !app.getSystemService(KeyguardManager::class.java).isDeviceLocked
    }.getOrDefault(false)

    private fun prefs(app: Context) = app.getSharedPreferences("keeco-assistant", Context.MODE_PRIVATE)

    private fun reset() {
        main.removeCallbacks(expiry)
        permit = null
        discard()
    }

    private fun prune() {
        main.removeCallbacks(expiry)
        val active = permit ?: return
        val remaining = active.expires - System.currentTimeMillis()
        if (remaining <= 0L) return reset()
        val ttl = (draft?.expires ?: Long.MAX_VALUE) - SystemClock.elapsedRealtime()
        if (ttl <= 0L) draft = null
        main.postDelayed(expiry, minOf(remaining, if (draft != null) ttl else 86_400_000L))
    }

    @Synchronized fun close(issuer: Any) {
        // Engine shutdown is not logout. Keep the owner digest, never an in-flight choice or claim.
        if (permit?.issuer === issuer) reset()
    }

    @Synchronized fun revoke(app: Context, issuer: Any) {
        if (permit?.issuer?.let { it !== issuer } == true) return
        reset()
        prefs(app).edit(commit = true) { clear() }
    }

    @Synchronized fun update(app: Context, issuer: Any, input: JSONObject) {
        val scope = (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
        val until = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        if (scope == null || until <= System.currentTimeMillis()) return revoke(app, issuer)
        val owner = KeecoJobLedger.digest(scope.toByteArray())
        prune()
        if (permit?.owner != owner || permit?.issuer?.let { it !== issuer } == true) reset()
        permit = (permit ?: Permit(owner, until, issuer)).also { it.expires = until; it.issuer = issuer }
        prefs(app).edit(commit = true) { putString("owner", owner); putLong("expires", until) }
        prune()
        if (draft != null) KeecoDeviceFacilities.resumeAssistant()
    }

    @Synchronized fun ticket(issuer: Any, scope: String): Any? {
        prune()
        return permit?.takeIf { it.issuer === issuer && it.owner == KeecoJobLedger.digest(scope.toByteArray()) }
    }

    @Synchronized fun preview(app: Context, close: () -> Unit): Any? {
        if (!held(app)) return null
        if (permit == null) {
            // A cold start may show the local choice. Only a live trusted host for this owner can claim it.
            val stored = prefs(app)
            val owner = stored.getString("owner", null) ?: return null
            permit = Permit(owner, stored.getLong("expires", 0L), null)
        }
        prune()
        if (closePreview != null || draft != null || permit == null) return null
        closePreview = close
        return permit
    }

    @Synchronized fun dismiss(close: () -> Unit) {
        if (closePreview === close) closePreview = null
    }

    @Synchronized fun offer(app: Context, ticket: Any, close: () -> Unit, text: String?): Boolean {
        prune()
        if (ticket !== permit || closePreview !== close || draft != null || !held(app)) return false
        if (text != null && (text.isBlank() || text.length > 2000)) return false
        closePreview = null
        draft = Draft(text)
        prune()
        return true
    }

    @Synchronized private fun discard() {
        draft = null
        closePreview?.let { main.post(it) }
        closePreview = null
    }

    @Synchronized fun pending(app: Context, issuer: Any? = null): Boolean {
        prune()
        val active = permit?.issuer ?: return false
        if (issuer != null && active !== issuer) return false
        val item = draft ?: return false
        if (!held(app)) {
            draft = null
            return false
        }
        return item.claimed == null
    }

    @Synchronized fun receipt(task: KeecoSystemTask?): JSONObject? {
        prune()
        if (task == null || permit == null || task.jobTicket !== permit) return null
        if (!held(task.host)) {
            discard()
            return null
        }
        val item = draft?.takeIf { it.claimed === task } ?: return null
        return JSONObject().put("status", "completed")
            .put("data", JSONObject().put("pending", true).put("text", item.text))
    }

    @Synchronized fun release(task: KeecoSystemTask?) {
        if (task != null && draft?.claimed === task) draft = null
    }

    @Synchronized private fun take(task: KeecoSystemTask) {
        validate(task)
        val present = pending(task.host)
        if (present) draft?.claimed = task
        // Keep context out of the job result. Each poll checks the live role, lease and claim again.
        task.data(JSONObject().put("pending", present))
    }

    @Synchronized private fun validate(task: KeecoSystemTask) {
        prune()
        if (permit?.issuer == null || task.jobTicket !== permit)
            throw KeecoDeviceData.Refused("assistant_session_expired")
    }

    private fun settings(app: Context): Intent? {
        val pm = app.packageManager
        for (action in listOf(Settings.ACTION_VOICE_INPUT_SETTINGS, Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)) {
            val intent = Intent(action)
            val info = pm.resolveActivity(intent, PackageManager.MATCH_SYSTEM_ONLY or PackageManager.MATCH_DEFAULT_ONLY)
                ?.activityInfo ?: continue
            if (info.exported) return intent.setClassName(info.packageName, info.name)
        }
        return null
    }

    @RequiresApi(29)
    fun perform(task: KeecoSystemTask) {
        validate(task)
        val host = task.host
        if (!supported(host)) return task.fail("assistant_unavailable")
        val roles = host.getSystemService(RoleManager::class.java)
        if (!roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)) discard()
        fun status() {
            validate(task)
            val granted = roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)
            if (task.action == "assistant.request" && !granted) task.fail("assistant_unavailable")
            else task.data(JSONObject().put("held", granted))
        }
        when (task.action) {
            "assistant.status" -> status()
            "assistant.request" -> {
                if (roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)) return status()
                // The assistant role may be available but not requestable through createRequestRoleIntent.
                // Settings returns no grant result. Recheck the actual role when the person returns.
                task.settings(settings(host) ?: return task.fail("assistant_unavailable")) {
                    validate(task)
                    if (roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)) status() else task.finish("cancelled")
                }
            }
            "assistant.settings" -> {
                discard()
                host.startActivity(settings(host) ?: return task.fail("assistant_unavailable"))
                task.finish("opened")
            }
            "assistant.take" -> take(task)
        }
    }
}
