package ac.cn.tlaic.keeco

import android.Manifest
import android.app.Activity
import android.app.AlarmManager
import android.app.AppOpsManager
import android.app.NotificationManager
import android.bluetooth.BluetoothManager
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.os.Process
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream

/** What the system currently lets KeeCo reach, what another app handed over through the share
 *  sheet, and the one use of a verification code: onto the clipboard, at the person's own tap. */
internal object KeecoDeviceAccess {
    val actions = listOf("access.read", "access.request", "access.minimum", "access.expand", "code.copy", "share.receive") +
        if (Build.VERSION.SDK_INT >= 34) listOf("access.select") else emptyList()
    private val names = listOf("calendar", "contacts", "photos", "location", "sms", "calls", "notifications", "notification-access", "alarms", "settings-write", "do-not-disturb", "usage", "music", "bluetooth", "bluetooth-scan", "camera", "microphone", "motion")

    /** The system further filters selected items in MediaStore, including after a reselection. */
    data class VisualMedia(val photos: Boolean, val videos: Boolean, val selected: Boolean) {
        val any get() = photos || videos || selected
        val full get() = photos && videos
        // A whole image or video collection can also carry the selected-media grant.
        val canReselect get() = selected && !photos && !videos
        val limitedTo get() = when {
            selected || photos == videos -> null
            photos -> "images"
            else -> "videos"
        }
        fun filter(kind: String?): String? {
            val image = kind != "video" && (photos || selected)
            val video = kind != "photo" && (videos || selected)
            return when {
                image && video -> "media_type IN (1,3)"
                image -> "media_type = 1"
                video -> "media_type = 3"
                else -> null
            }
        }
    }

    fun visualMedia(context: Context): VisualMedia {
        fun has(permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
        if (Build.VERSION.SDK_INT < 33) {
            val media = has(Manifest.permission.READ_EXTERNAL_STORAGE)
            return VisualMedia(media, media, false)
        }
        return VisualMedia(has(Manifest.permission.READ_MEDIA_IMAGES), has(Manifest.permission.READ_MEDIA_VIDEO),
            Build.VERSION.SDK_INT >= 34 && has(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED))
    }

    /** The runtime permissions behind a name; empty when the system has no prompt for it. */
    fun runtime(name: String): Array<String> = when (name) {
        "camera" -> arrayOf(Manifest.permission.CAMERA)
        "microphone" -> arrayOf(Manifest.permission.RECORD_AUDIO)
        "motion" -> if (Build.VERSION.SDK_INT >= 29) arrayOf(Manifest.permission.ACTIVITY_RECOGNITION) else emptyArray()
        "calendar" -> arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
        "contacts" -> arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
        "photos" ->
            if (Build.VERSION.SDK_INT >= 34) arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
            else if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO)
            else arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        "location" -> arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
        "sms" -> arrayOf(Manifest.permission.READ_SMS)
        "calls" -> arrayOf(Manifest.permission.READ_CALL_LOG)
        "notifications" -> if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.POST_NOTIFICATIONS) else emptyArray()
        "music" -> if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.READ_MEDIA_AUDIO) else arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        "bluetooth" -> if (Build.VERSION.SDK_INT >= 31) arrayOf(Manifest.permission.BLUETOOTH_CONNECT) else emptyArray()
        "bluetooth-scan" -> if (Build.VERSION.SDK_INT >= 31) arrayOf(Manifest.permission.BLUETOOTH_SCAN) else emptyArray()
        else -> emptyArray<String>().also { require(name in names) }
    }

    private fun preferences(context: Context) = context.getSharedPreferences("keeco-device-access", Context.MODE_PRIVATE)
    /** The system does not say whether it ever asked; a refusal is told from silence by remembering each prompt. */
    fun asked(context: Context, permissions: Array<String>) {
        val known = preferences(context).getStringSet("asked", emptySet()).orEmpty()
        if (!known.containsAll(permissions.toList())) preferences(context).edit().putStringSet("asked", known + permissions).apply()
    }

    fun state(context: Context, name: String): String {
        fun has(permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
        fun switched(on: Boolean) = if (on) "granted" else "denied"
        val features = context.packageManager
        return when (name) {
            "notifications" -> if (NotificationManagerCompat.from(context).areNotificationsEnabled()) "granted"
                else if (Build.VERSION.SDK_INT >= 33 && Manifest.permission.POST_NOTIFICATIONS !in preferences(context).getStringSet("asked", emptySet()).orEmpty()) "not-determined" else "denied"
            "notification-access" -> switched(KeecoNotificationListener.granted(context))
            "alarms" -> switched(Build.VERSION.SDK_INT < 31 || context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms())
            "settings-write" -> switched(Settings.System.canWrite(context))
            "do-not-disturb" -> switched(context.getSystemService(NotificationManager::class.java).isNotificationPolicyAccessGranted)
            "usage" -> context.getSystemService(AppOpsManager::class.java).let { ops ->
                @Suppress("DEPRECATION") val mode = if (Build.VERSION.SDK_INT >= 29) ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName) else ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
                switched(mode == AppOpsManager.MODE_ALLOWED)
            }
            else -> {
                val wanted = runtime(name)
                if ((name == "sms" || name == "calls") && !features.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) "unavailable"
                else if (name == "camera" && !KeecoCapture.hasCamera(context)) "unavailable"
                else if (name == "microphone" && !features.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)) "unavailable"
                else if (name == "motion" && !features.hasSystemFeature(PackageManager.FEATURE_SENSOR_STEP_COUNTER)) "unavailable"
                else if (name == "bluetooth" && context.getSystemService(BluetoothManager::class.java)?.adapter == null) "unavailable"
                else if (name == "bluetooth-scan" && !KeecoBluetooth.supported(context, "bluetooth.pick")) "unavailable"
                else if (wanted.isEmpty()) "granted"
                else if (name == "photos" && visualMedia(context).let { it.any && !it.full }) "limited"
                else if (name == "location" && !has(Manifest.permission.ACCESS_FINE_LOCATION) && has(Manifest.permission.ACCESS_COARSE_LOCATION)) "limited"
                else if ((name == "calendar" || name == "contacts") && wanted.any(::has) && !wanted.all(::has)) "limited"
                else if (wanted.any(::has)) "granted"
                else if (wanted.none { it in preferences(context).getStringSet("asked", emptySet()).orEmpty() }) "not-determined"
                else "denied"
            }
        }
    }

    fun minimum(name: String): String? = when (name) {
        "calendar" -> Manifest.permission.READ_CALENDAR
        "contacts" -> Manifest.permission.READ_CONTACTS
        "location" -> Manifest.permission.ACCESS_COARSE_LOCATION
        else -> null
    }

    fun expansion(name: String, from: String): Array<String>? = when (name) {
        "calendar", "contacts" -> when (from) {
            "read" -> arrayOf(runtime(name).last())
            "write" -> arrayOf(runtime(name).first())
            else -> null
        }
        // Android 12+ requires COARSE alongside FINE even if COARSE was granted previously.
        "location" -> if (from == "approximate") runtime(name) else null
        else -> null
    }

    private fun canPrompt(context: Context, name: String, permission: String): Boolean {
        val pm = context.packageManager
        if (name == "location" && !pm.hasSystemFeature(PackageManager.FEATURE_LOCATION)) return false
        if (permission in preferences(context).getStringSet("asked", emptySet()).orEmpty() &&
            (context as? Activity)?.shouldShowRequestPermissionRationale(permission) != true) return false
        return runCatching { !pm.isPermissionRevokedByPolicy(permission, context.packageName) }.getOrDefault(false)
    }

    // Android may silently grant an additional permission in a group the person already allowed.
    // Only their explicit request from the permissions page can increase partial access.
    fun requiresExpansion(context: Context, requested: Array<String>): Boolean = requested.any { permission ->
        val group = when (permission) {
            Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR -> "calendar"
            Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS -> "contacts"
            Manifest.permission.ACCESS_FINE_LOCATION -> "location"
            else -> return@any false
        }
        context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED && state(context, group) == "limited"
    }

    fun row(context: Context, name: String): JSONObject {
        val state = state(context, name)
        val result = JSONObject().put("permission", name).put("state", state)
        if (state == "not-determined" && minimum(name)?.let { canPrompt(context, name, it) } == true)
            result.put("canRequestMinimum", true)
        if (state == "limited") when (name) {
            "calendar", "contacts" -> {
                val (read, write) = runtime(name).map { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
                if (read != write) result.put("limitedTo", if (read) "read" else "write")
            }
            "location" -> result.put("limitedTo", "approximate")
            "photos" -> visualMedia(context).let { media ->
                if (media.canReselect) result.put("canSelect", true)
                else media.limitedTo?.let { result.put("limitedTo", it) }
            }
        }
        expansion(name, result.optString("limitedTo"))?.lastOrNull()?.let { missing ->
            if (canPrompt(context, name, missing)) result.put("canExpand", true)
        }
        return result
    }

    fun requestedResult(context: Context, name: String, expand: Boolean): JSONObject? {
        val permission = minimum(name) ?: return null
        val result = row(context, name)
        if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) return null
        return result.takeIf { it.optString("state") == "granted" ||
            !expand && it.optString("limitedTo") == (if (name == "location") "approximate" else "read") }
    }

    fun read(context: Context): JSONObject = JSONObject().put("access", JSONArray(names.map { row(context, it) }))

    /** Where the person can allow what the system has no prompt for, or no longer offers one for. */
    fun settings(context: Context, name: String): Intent {
        val own = Uri.fromParts("package", context.packageName, null)
        return when (name) {
            "notification-access" -> Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
            "alarms" -> if (Build.VERSION.SDK_INT >= 31) Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, own) else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, own)
            "settings-write" -> Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, own)
            "do-not-disturb" -> Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)
            "usage" -> Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)
            "notifications" -> if (Build.VERSION.SDK_INT >= 26) Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName) else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, own)
            else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, own).also { require(name in names) }
        }
    }

    fun manage(context: Context, name: String): Boolean {
        if (name == "notification-access" && Build.VERSION.SDK_INT >= 30) {
            val service = ComponentName(context, KeecoNotificationListener::class.java)
            val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, service.flattenToString())
            if (runCatching { context.startActivity(intent) }.isSuccess) return true
        }
        return runCatching { context.startActivity(settings(context, name)) }.isSuccess
    }

    fun bounded(stream: InputStream, verify: () -> Unit = {}): ByteArray {
        val output = ByteArrayOutputStream(); val buffer = ByteArray(65536)
        while (true) {
            verify()
            val count = stream.read(buffer)
            if (count < 0) break
            if (output.size() + count > KeecoDeviceData.LIMIT) throw KeecoDeviceData.Refused("media_unavailable_or_too_large")
            output.write(buffer, 0, count)
        }
        return output.toByteArray()
    }

    /** The code in one message or notification, read again from the system. It is returned only to
     *  be placed on the clipboard; it never enters a result or a log. */
    fun code(context: Context, source: String, ref: String): String {
        require(ref.length in 1..512)
        val fields: List<String> = when (source) {
            "sms", "mms" -> {
                if (context.checkSelfPermission(Manifest.permission.READ_SMS) != PackageManager.PERMISSION_GRANTED) throw KeecoDeviceData.Refused("permission_denied")
                require(ref.startsWith("$source:"))
                val id = ref.substring(source.length + 1).toLong()
                if (source == "mms") {
                    val subject = context.contentResolver.query(Uri.parse("content://mms/$id"),
                        arrayOf("sub", "sub_cs"), null, null, null)?.use {
                        if (it.moveToFirst()) KeecoDeviceData.mmsSubject(it.getString(0), it.getInt(1)) else null
                    }
                    listOf(subject.orEmpty(), KeecoDeviceData.mmsParts(context, id).first)
                }
                else context.contentResolver.query(Uri.parse("content://sms/$id"), arrayOf("body"), null, null, null)?.use { if (it.moveToFirst()) listOf(it.getString(0).orEmpty()) else null } ?: emptyList()
            }
            "notification" -> {
                if (!KeecoNotificationListener.granted(context)) throw KeecoDeviceData.Refused("permission_denied")
                KeecoNotificationListener.connect(context).activeNotifications.firstOrNull { it.key == ref }?.notification?.extras?.let { extras ->
                    listOf(extras.getCharSequence(android.app.Notification.EXTRA_TITLE), extras.getCharSequence(android.app.Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(android.app.Notification.EXTRA_TEXT)).map { it?.toString().orEmpty() }
                } ?: emptyList()
            }
            else -> throw IllegalArgumentException("source")
        }
        val wording = Regex("验证码|校验码|动态码|动态密码|口令|verification|passcode|otp|\\bcode\\b", RegexOption.IGNORE_CASE)
        if (!wording.containsMatchIn(fields.joinToString("\n"))) throw KeecoDeviceData.Refused("code_unavailable")
        return fields.firstNotNullOfOrNull { Regex("(?<![0-9])[0-9]{4,8}(?![0-9])").find(it)?.value } ?: throw KeecoDeviceData.Refused("code_unavailable")
    }
    fun copy(context: Context, code: String) {
        val clip = ClipData.newPlainText("KeeCo", code)
        // Keeps the code out of the system's clipboard preview.
        clip.description.extras = PersistableBundle().apply { putBoolean(if (Build.VERSION.SDK_INT >= 33) ClipDescription.EXTRA_IS_SENSITIVE else "android.content.extra.IS_SENSITIVE", true) }
        (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(clip)
    }
}
