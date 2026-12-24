package ac.cn.tlaic.keeco

import android.Manifest
import android.app.role.RoleManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.telecom.TelecomManager
import androidx.annotation.RequiresApi
import org.json.JSONArray
import org.json.JSONObject

/** The plugin can ask Android about its role. Calls and messages stay with the system components. */
internal object KeecoCommunicationRoles {
    const val PHONE = "phoneApp"
    const val MESSAGES = "messageApp"
    const val EXPIRED = "communication_session_expired"
    val actions = listOf(PHONE, MESSAGES).flatMap { app ->
        listOf("status", "open", "request", "settings").map { action -> "$app.$action" }
    }.toSet()

    private class Lease(val issuer: Any, val owner: String, var expires: Long)
    private val sessions = mutableMapOf<String, Lease>()
    private fun owner(account: String) = KeecoJobLedger.digest(account.toByteArray())

    @Synchronized fun revoke(issuer: Any, operation: String? = null) {
        sessions.entries.removeAll { it.value.issuer === issuer &&
            (operation == null || it.key == operation.substringBefore('.')) }
    }

    @Synchronized fun update(issuer: Any, operation: String, input: JSONObject) {
        val app = operation.substringBefore('.')
        val scope = (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
        val expires = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        val now = System.currentTimeMillis()
        if (scope == null || expires <= now) return revoke(issuer, operation)
        val account = owner(scope)
        val current = sessions[app]
        if (current != null && current.issuer === issuer && current.owner == account && current.expires > now)
            current.expires = expires
        else sessions[app] = Lease(issuer, account, expires)
    }

    @Synchronized fun ticket(issuer: Any, action: String, account: String): Any? =
        sessions[action.substringBefore('.')]?.takeIf {
            it.issuer === issuer && it.owner == owner(account) && it.expires > System.currentTimeMillis()
        }

    @Synchronized private fun check(task: KeecoSystemTask) {
        val lease = sessions[task.action.substringBefore('.')]
        if (!task.active || lease == null || lease !== task.jobTicket || lease.expires <= System.currentTimeMillis() ||
            lease.owner != owner(task.account)) throw KeecoDeviceData.Refused(EXPIRED)
    }

    @RequiresApi(29)
    private fun role(phone: Boolean) = if (phone) RoleManager.ROLE_DIALER else RoleManager.ROLE_SMS

    @RequiresApi(29)
    fun supported(app: Context, action: String): Boolean {
        val phone = action.startsWith("$PHONE.")
        val feature = when {
            Build.VERSION.SDK_INT < 33 -> PackageManager.FEATURE_TELEPHONY
            phone -> PackageManager.FEATURE_TELEPHONY_CALLING
            else -> PackageManager.FEATURE_TELEPHONY_MESSAGING
        }
        return app.packageManager.hasSystemFeature(feature) &&
            app.getSystemService(RoleManager::class.java).isRoleAvailable(role(phone))
    }

    fun phoneHeld(app: Context): Boolean = Build.VERSION.SDK_INT >= 29 && runCatching {
        app.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_DIALER) &&
            app.getSystemService(TelecomManager::class.java).defaultDialerPackage == app.packageName
    }.getOrDefault(false)

    @RequiresApi(29)
    private fun held(app: Context, phone: Boolean) =
        if (phone) phoneHeld(app) else KeecoMessaging.roleHeld(app)

    @RequiresApi(29)
    private fun status(task: KeecoSystemTask, phone: Boolean): JSONObject {
        check(task)
        val app = task.host
        val held = held(app, phone)
        fun allowed(permission: String) = held && app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
        // Public APIs expose current grants, not whether a particular role supplied each one.
        val additional = JSONArray()
        fun grant(name: String, permission: String) {
            if (allowed(permission)) additional.put(name)
        }
        grant("contacts.read", Manifest.permission.READ_CONTACTS)
        grant("contacts.write", Manifest.permission.WRITE_CONTACTS)
        grant("camera", Manifest.permission.CAMERA)
        grant("microphone", Manifest.permission.RECORD_AUDIO)
        grant("calls.read", Manifest.permission.READ_CALL_LOG)
        if (phone) {
            grant("sms.read", Manifest.permission.READ_SMS)
            grant("sms.send", Manifest.permission.SEND_SMS)
        }
        grant("sms.receive", Manifest.permission.RECEIVE_SMS)
        grant("mms.receive", Manifest.permission.RECEIVE_MMS)
        grant("wapPush.receive", Manifest.permission.RECEIVE_WAP_PUSH)
        if (Build.VERSION.SDK_INT >= 33) {
            grant("images.read", Manifest.permission.READ_MEDIA_IMAGES)
            grant("video.read", Manifest.permission.READ_MEDIA_VIDEO)
            grant("audio.read", Manifest.permission.READ_MEDIA_AUDIO)
            if (Build.VERSION.SDK_INT >= 34 && !(allowed(Manifest.permission.READ_MEDIA_IMAGES) &&
                allowed(Manifest.permission.READ_MEDIA_VIDEO)))
                grant("visual.selected", Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        } else grant("storage.read", Manifest.permission.READ_EXTERNAL_STORAGE)
        if (!phone) grant("phone.call", Manifest.permission.CALL_PHONE)
        return JSONObject().put("held", held).put("additionalGrants", additional).apply {
            if (phone) {
                put("notificationsEnabled", KeecoCallAlerts.notificationsEnabled(app))
                put("fullScreenAllowed", KeecoCallAlerts.fullScreenAllowed(app))
                put("canCall", allowed(Manifest.permission.CALL_PHONE))
            } else {
                put("notificationsEnabled", KeecoMessaging.notificationsEnabled(app))
                put("canRead", allowed(Manifest.permission.READ_SMS))
                put("canSend", allowed(Manifest.permission.SEND_SMS))
            }
        }
    }

    @RequiresApi(29)
    fun perform(task: KeecoSystemTask) {
        check(task)
        val app = task.host
        val phone = task.action.startsWith("$PHONE.")
        fun unavailable(): Nothing = throw KeecoDeviceData.Refused(
            if (phone) "phone_app_unavailable" else "message_app_unavailable")
        if (!supported(app, task.action)) unavailable()
        when (task.action.substringAfter('.')) {
            "status" -> task.data(status(task, phone))
            "request" -> {
                if (held(app, phone)) return task.data(status(task, phone))
                val manager = app.getSystemService(RoleManager::class.java)
                task.activity(manager.createRequestRoleIntent(role(phone))) {
                    val state = status(task, phone)
                    if (!state.getBoolean("held")) unavailable()
                    task.data(state)
                }
            }
            "settings" -> {
                val intent = Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)
                val resolved = app.packageManager.resolveActivity(intent, PackageManager.MATCH_SYSTEM_ONLY or
                    PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo ?: unavailable()
                check(task)
                app.startActivity(intent.setClassName(resolved.packageName, resolved.name))
                task.finish("opened")
            }
            "open" -> {
                check(task)
                if (!held(app, phone)) unavailable()
                val intent = if (phone) Intent(app, KeecoPhoneActivity::class.java).setAction(Intent.ACTION_DIAL)
                    else Intent(app, KeecoMessagingActivity::class.java)
                app.startActivity(intent)
                task.finish("opened")
            }
            else -> unavailable()
        }
    }
}
