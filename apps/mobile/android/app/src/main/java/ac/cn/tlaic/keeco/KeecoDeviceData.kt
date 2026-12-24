package ac.cn.tlaic.keeco

import android.Manifest
import android.app.AlarmManager
import android.app.role.RoleManager
import androidx.core.content.edit
import android.app.usage.UsageStatsManager
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.CalendarContract
import android.provider.CallLog
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.Settings
import android.provider.Telephony
import android.service.notification.StatusBarNotification
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.location.LocationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.text.DateFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The trusted realm validates every record again before it leaves the device owner. */
internal class KeecoDeviceData(private val context: Context, val action: String, private val input: JSONObject, private val account: String = "",
                               private val continueWrite: () -> Unit = {},
                               private val beforeWrite: () -> Unit = {}) : KeecoDeviceOperation {
    /** The request is well formed but this device cannot serve it; `code` tells the caller why. */
    class Refused(val code: String) : Exception()

    companion object {
        val actions: List<String>
            get() = listOf("calendar.read", "calendars.read", "contacts.read", "contact.create", "status.read", "location.read",
                "alarms.read", "alarm.cancel", "notification.schedule", "sms.read", "mms.read", "calls.read", "systemNotifications.read", "usage.read", "bluetooth.read", "music.read", "apps.read", "wifi.read") +
                if (Build.VERSION.SDK_INT >= 28) listOf("photos.read", "albums.read", "photo.fetch") else emptyList()
        // A matching, explicit approval covers the fields shown on a single task card.
        val approvable = setOf(
            "alarms.read", "music.read", "notification.schedule", "event.create", "contact.create", "settings.set",
            "calendar.read", "calendars.read", "contacts.read", "albums.read", "photos.read", "location.read",
            "clock.alarm", "timer.start", "camera.capture", "audio.record", "screen.record", "bluetooth.pick",
            "speech.recognize", "notifications.read", "steps.counter", "usb.read", "mediaSessions.read",
            "speech.speak", "maps.open", "maps.lookup", "note.create", "app.open", "downloads.open", "print.jobs", "downloads.list"
        )
        private val agentInputs = mapOf(
            "calendar.read" to setOf("limit", "startAt", "endAt", "startMs", "endMs", "calendars"),
            "calendars.read" to setOf("limit"),
            "contacts.read" to setOf("limit", "name", "phoneNumber"),
            "photos.read" to setOf("limit", "startAt", "endAt", "startMs", "endMs", "kind", "countOnly", "includeAlbums"),
            "albums.read" to setOf("limit")
        )
        fun agentRead(action: String, request: JSONObject, envelope: JSONObject): Boolean {
            val allowed = agentInputs[action] ?: return false
            if (envelope.length() != 3 || envelope.opt("action") != action ||
                !envelope.has("input") || envelope.opt("agentRead") != true) return false
            return request.keys().asSequence().all { key ->
                key in allowed && when (key) {
                    "limit", "startMs", "endMs" -> request.opt(key) is Number
                    "startAt", "endAt" -> request.opt(key) is String && request.has(key.removeSuffix("At") + "Ms")
                    "countOnly" -> request.opt(key) is Boolean
                    "includeAlbums" -> request.opt(key) == false // No album breakdown on Android.
                    "calendars" -> request.optJSONArray(key) != null
                    else -> request.opt(key) is String
                }
            }
        }

        fun cardApproved(action: String, request: JSONObject, envelope: JSONObject): Boolean {
            if (envelope.opt("approved") != true || action !in approvable || envelope.has("agentRead") ||
                request.has("agentRead") || envelope.opt("continuation") == true || request.has("cursor") ||
                request.has("album") || request.has("chooseOnDevice")) return false
            return action != "location.read" || (!envelope.has("continuation") &&
                (request.length() == 0 || request.length() == 1 && request.opt("approximate") is Boolean))
        }
        const val LIMIT = 16 * 1024 * 1024

        // A photo or video is named to the agent by a reference minted when a confirmed read listed
        // it, so a fetch can never reach one the person was not shown a listing for.
        private data class Media(val id: Long, val video: Boolean, val size: Long, val modified: Long, val generation: Long, val added: Long) {
            fun sameItem(other: Media): Boolean =
                this == other || id == other.id && video == other.video && added > 0 && added == other.added
        }
        private val versions get() = listOf("_size", "date_modified") + if (Build.VERSION.SDK_INT >= 30)
            listOf("generation_modified", "generation_added") else listOf("date_added")
        private fun Cursor.media(id: Long, video: Boolean) = Media(id, video, getLong(getColumnIndexOrThrow("_size")),
            getLong(getColumnIndexOrThrow("date_modified")), getColumnIndex("generation_modified").let { if (it < 0) 0L else getLong(it) },
            getLong(getColumnIndexOrThrow(if (Build.VERSION.SDK_INT >= 30) "generation_added" else "date_added")))
        private val photoRefs = HashMap<Long, String>()
        private val photoIds = HashMap<String, Media>()
        private fun photoRef(item: Media): String = synchronized(photoRefs) {
            val previous = photoRefs[item.id]
            if (previous != null && photoIds[previous]?.sameItem(item) == true) previous.also { photoIds[it] = item }
            else UUID.randomUUID().toString().also {
                if (previous != null) photoIds.remove(previous)
                photoRefs[item.id] = it
                photoIds[it] = item
            }
        }
        private val files: Uri get() = MediaStore.Files.getContentUri("external")

        fun mmsSubject(raw: String?, charset: Int): String {
            // Some providers already decode UTF-8. Preserve their original text for code detection.
            if (raw == null) return ""
            if (charset != 106 || raw.any { it.code > 255 }) return raw
            return try { raw.toByteArray(Charsets.ISO_8859_1).decodeToString(throwOnInvalidSequence = true) }
            catch (_: java.nio.charset.CharacterCodingException) { raw }
        }

        /** The text parts of one multimedia message, and how many other parts it carries. */
        fun mmsParts(context: Context, id: Long): Pair<String, Int> {
            val text = StringBuilder(); var others = 0
            context.contentResolver.query(Uri.parse("content://mms/part"), arrayOf("_id", "ct", "text"), "mid = ?", arrayOf(id.toString()), "seq ASC, _id ASC")?.use {
                while (it.moveToNext()) when (it.getString(1)) {
                    "text/plain" -> {
                        val part = it.getString(2) ?: runCatching { context.contentResolver.openInputStream(Uri.parse("content://mms/part/" + it.getLong(0)))?.use { stream -> stream.readBytes().toString(Charsets.UTF_8) } }.getOrNull()
                        if (!part.isNullOrEmpty() && text.length < 4000) { if (text.isNotEmpty()) text.append('\n'); text.append(part) }
                    }
                    "application/smil" -> {}
                    else -> others++
                }
            }
            return text.toString() to others
        }

        fun clip(value: CharSequence?, max: Int): String {
            val text = value?.toString().orEmpty()
            if (text.length <= max) return text
            return text.substring(0, if (Character.isHighSurrogate(text[max - 1])) max - 1 else max)
        }
        fun stamp(ms: Long): String = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssXXX", Locale.US).format(Date(ms))

        val packageId = Regex("^[A-Za-z0-9._]{1,255}$")
        fun packages(list: JSONArray): Set<String> {
            require(list.length() <= 100)
            return (0 until list.length()).map { index -> list.getString(index).also { require(packageId.matches(it)) } }.toSet()
        }
        val smsColumns = arrayOf(Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.DATE, Telephony.Sms.BODY, Telephony.Sms.READ, Telephony.Sms.TYPE)
        fun smsRecord(row: Cursor): JSONObject = JSONObject().put("ref", "sms:" + row.getLong(0)).put("number", clip(row.getString(1), 100)).put("at", stamp(row.getLong(2))).put("body", clip(row.getString(3), 2000))
            .put("read", row.getInt(4) != 0).put("direction", if (row.getInt(5) == Telephony.Sms.MESSAGE_TYPE_SENT) "sent" else "received")
        val callColumns = arrayOf(CallLog.Calls._ID, CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME, CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.TYPE)
        fun callRecord(row: Cursor): JSONObject = JSONObject().put("ref", "call:" + row.getLong(0)).put("number", clip(row.getString(1), 100)).put("name", clip(row.getString(2), 500)).put("at", stamp(row.getLong(3)))
            .put("durationSeconds", row.getLong(4).coerceIn(0, 864000)).put("direction", when (row.getInt(5)) {
                CallLog.Calls.INCOMING_TYPE -> "incoming"
                CallLog.Calls.OUTGOING_TYPE -> "outgoing"
                CallLog.Calls.MISSED_TYPE -> "missed"
                CallLog.Calls.REJECTED_TYPE -> "rejected"
                else -> "other"
            })
        /** Whether a read may show this notification: never KeeCo's own, a running task's, or a group's summary line. */
        fun shown(context: Context, item: StatusBarNotification) =
            item.packageName != context.packageName && item.notification.flags and (Notification.FLAG_ONGOING_EVENT or Notification.FLAG_GROUP_SUMMARY) == 0
        fun notificationRecord(context: Context, item: StatusBarNotification): JSONObject {
            val extras = item.notification.extras
            @Suppress("DEPRECATION") val source = extras.getParcelable<ApplicationInfo>("android.appInfo")
            return JSONObject().put("ref", clip(item.key, 512)).put("app", clip(item.packageName, 255))
                .put("appName", clip(source?.let { runCatching { it.loadLabel(context.packageManager) }.getOrNull() } ?: item.packageName, 500))
                .put("title", clip(extras.getCharSequence(Notification.EXTRA_TITLE), 500))
                .put("text", clip(extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(Notification.EXTRA_TEXT), 2000))
                .put("at", stamp(item.postTime.coerceIn(0, 4102444800000L)))
        }
    }

    private val paged = action.endsWith(".read") && action !in setOf("status.read", "location.read", "wifi.read")
    private val countOnly = input.opt("countOnly")?.let {
        require(action == "photos.read" && it is Boolean && (!it || !input.has("cursor")))
        it
    } ?: false
    private val limit = if (paged && (!countOnly || input.has("limit"))) input.getInt("limit").also { require(it in 1..100) } else 1
    private val offset = if (paged && input.has("cursor")) input.getString("cursor").let { require(it.length <= 9); it.toInt() }.also { require(it > 0) } else 0
    private val start = time("startMs")
    private val end = time("endMs")
    private val at = time("atMs")
    private val name = text("name", 200)
    private val phoneNumber = text("phoneNumber", 33)
    private val number = text("number", 100)
    private val app = text("app", 255)
    private val apps = if (input.has("apps")) packages(input.getJSONArray("apps")) else null
    private val label = text("title", 100)
    private val body = text("body", 500)
    private val organization = if (input.opt("organization") == "") null else text("organization", 200)
    private val query = text("query", 200)
    private val kind = text("kind", 5)
    private val mediaLabel get() = when (kind) { "photo" -> "照片"; "video" -> "视频"; else -> "照片和视频" }
    private val album = text("album", 512)
    private val ref = if (action == "alarm.cancel") input.getString("ref").also { require(it.length in 1..512) } else null
    private val serviceOnly = if (input.has("serviceOnly")) input.get("serviceOnly") as Boolean else false
    private val approximate = if (input.has("approximate")) input.get("approximate") as Boolean else false
    private val phones = texts("phoneNumbers", 33)
    private val emails = texts("emailAddresses", 320)
    private val calendars: List<Long>? = if (input.has("calendars")) input.getJSONArray("calendars").let { list ->
        require(list.length() <= 50); (0 until list.length()).map { list.getString(it).also { ref -> require(ref.startsWith("calendar:")) }.substring(9).toLong() }
    } else null
    val emptyCalendarScope = action == "calendar.read" && calendars?.isEmpty() == true
    private val media: Media?
    private val previewOnly = action == "photo.fetch" && input.opt("preview") == true
    private val writes = action == "contact.create"

    init {
        require(action in actions)
        if (start != null && end != null) require(end > start)
        if (action in setOf("calendar.read", "usage.read")) require(start != null && end != null && end - start <= 31L * 86400000)
        if (action == "alarm.cancel") UUID.fromString(ref)
        if (action == "contact.create") { require(name != null); phones.forEach { require(Regex("^\\+?[0-9][0-9 ()-]{0,31}$").matches(it)) } }
        if (kind != null) require(kind == "photo" || kind == "video")
        if (album != null) require(Regex("^album:-?[0-9]{1,19}$").matches(album))
        if (action == "contacts.read") {
            require(name == null || phoneNumber == null)
            if (phoneNumber != null) require(Regex("^\\+?[0-9][0-9 ()-]{0,31}$").matches(phoneNumber))
        }
        if (app != null) require(packageId.matches(app))
        if (action == "notification.schedule") {
            val now = System.currentTimeMillis()
            require(at != null && label != null && at > now + 5000 && at <= now + 366L * 86400000)
        }
        media = if (action == "photo.fetch") synchronized(photoRefs) { photoIds[input.getString("ref")] } ?: throw Refused("data_unavailable") else null
        if (previewOnly && media?.video != false) throw Refused("data_unavailable")
    }

    private fun time(key: String): Long? = if (input.has(key)) input.getLong(key).also { require(it in 0..4102444800000L) } else null
    private fun text(key: String, max: Int): String? = if (input.has(key)) input.getString(key).also { require(it.isNotEmpty() && it.length <= max) } else null
    private fun texts(key: String, max: Int): List<String> = if (!input.has(key)) emptyList() else input.getJSONArray(key).let { list ->
        require(list.length() <= 5); (0 until list.length()).map { index -> list.getString(index).also { require(it.isNotEmpty() && it.length <= max) } }
    }

    override val confirms: Boolean get() = action != "status.read" && action != "apps.read" && !previewOnly
    override val pictured: Boolean get() = action == "photo.fetch"
    override val title: String
        get() = when (action) {
            "calendar.read" -> "读取手机日历"
            "calendars.read" -> "读取日历列表"
            "contacts.read" -> "读取手机通讯录"
            "contact.create" -> "新建联系人"
            "photos.read" -> if (countOnly) "统计${mediaLabel}数量" else "读取手机相册"
            "albums.read" -> "读取相簿列表"
            "photo.fetch" -> if (previewOnly) "预览相册照片" else if (media!!.video) "取用相册视频" else "取用相册照片"
            "location.read" -> "读取当前位置"
            "alarms.read" -> "查看旧版 KeeCo 闹钟"
            "alarm.cancel" -> "取消旧版 KeeCo 闹钟"
            "notification.schedule" -> "定时发系统通知"
            "sms.read" -> "读取短信"
            "mms.read" -> "读取彩信"
            "calls.read" -> "读取通话记录"
            "systemNotifications.read" -> "读取系统通知"
            "usage.read" -> "读取应用使用情况"
            "bluetooth.read" -> "读取已配对的蓝牙设备"
            "music.read" -> "读取音乐库"
            "wifi.read" -> "读取当前 Wi-Fi"
            else -> "读取手机状态"
        }
    override val scope: String
        get() {
            val format = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT)
            val range = "第 ${offset + 1}–${offset + limit} 条"
            val period = if (start == null && end == null) "不限时间" else (start?.let { format.format(Date(it)) } ?: "最早") + " — " + (end?.let { format.format(Date(it)) } ?: "最新")
            val senders = if (serviceOnly) "服务类号码" else ""
            return when (action) {
                "calendar.read" -> period + (if (calendars != null) "\n限你选定的 ${calendars.size} 个日历" else "") + "\n" + range
                "calendars.read" -> "手机里的各个日历和所属账户\n" + range
                "contacts.read" -> (if (name != null) "姓名包含“$name”的联系人" else if (phoneNumber != null) "号码为 $phoneNumber 的联系人" else "全部联系人") + "\n" + range
                "contact.create" -> (listOfNotNull(name, organization) + phones + emails).joinToString("\n")
                "photos.read" -> {
                    val selection = (if (start == null && end == null) "" else "$period\n") +
                        (if (album != null) "指定相簿中的" else "允许访问的") + mediaLabel
                    if (countOnly) "$selection\n只返回数量，不提供单项详情或内容。"
                    else "${selection}的总数、拍摄时间和尺寸\n$range"
                }
                "albums.read" -> "相册里的相簿和各自的数量\n" + range
                "photo.fetch" -> if (previewOnly) "仅在本机显示，不添加为附件，也不发送给模型。"
                    else if (media!!.video) "把这段视频交给当前任务。" else "把这张照片交给当前任务。"
                "location.read" -> if (approximate) "手机现在所在的大致位置和地名" else "手机现在所在的位置和地名"
                "alarms.read" -> "KeeCo 设的闹钟\n" + range
                "alarm.cancel" -> KeecoDeviceNotifications.alarms(context, account).firstOrNull { it.first == ref }?.let { format.format(Date(it.second)) + "\n" + it.third } ?: "KeeCo 设的一个闹钟"
                "notification.schedule" -> listOfNotNull(format.format(Date(at!!)), label, body).joinToString("\n")
                "sms.read" -> (if (number != null) "号码包含“$number”的${senders}短信" else senders + "短信") + "，" + period + "\n" + range
                "mms.read" -> (if (number != null) "号码包含“$number”的${senders}彩信" else senders + "彩信") + "，" + period + "\n" + range
                "calls.read" -> "通话记录，" + period + "\n" + range
                "usage.read" -> "各应用在前台的使用时长，" + period + "\n" + range
                "bluetooth.read" -> "已配对蓝牙设备的名称和类型\n" + range
                "music.read" -> (if (query != null) "标题、歌手或专辑包含“$query”的歌曲" else "音乐库里的歌曲") + "\n" + range
                "wifi.read" -> "读取当前 Wi-Fi 的名称"
                else -> (if (app != null) "$app 的通知" else if (apps != null) "你选定的 ${apps.size} 个应用的通知" else "通知栏里现有的通知") + "\n" + range
            }
        }

    private val requestedKind get() = media?.let { if (it.video) "video" else "photo" } ?: kind
    private fun mediaFilter() = KeecoDeviceAccess.visualMedia(context).filter(requestedKind) ?: throw Refused("permission_denied")

    private val needed: Array<String>
        get() = when (action) {
            "calendar.read", "calendars.read" -> if (emptyCalendarScope) emptyArray() else arrayOf(Manifest.permission.READ_CALENDAR)
            "contacts.read" -> arrayOf(Manifest.permission.READ_CONTACTS)
            "contact.create" -> arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
            "photos.read", "albums.read", "photo.fetch" -> {
                val current = KeecoDeviceAccess.visualMedia(context)
                // Limited access is a choice. Never prompt for the other collection during a read.
                if (current.any) emptyArray() else KeecoDeviceAccess.runtime("photos").filterNot {
                    Build.VERSION.SDK_INT >= 33 && (requestedKind == "video" && it == Manifest.permission.READ_MEDIA_IMAGES ||
                        requestedKind == "photo" && it == Manifest.permission.READ_MEDIA_VIDEO)
                }.toTypedArray()
            }
            "location.read" -> if (approximate) arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION) else arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
            "notification.schedule" -> KeecoDeviceAccess.runtime("notifications")
            "sms.read", "mms.read" -> arrayOf(Manifest.permission.READ_SMS)
            "calls.read" -> arrayOf(Manifest.permission.READ_CALL_LOG)
            "bluetooth.read" -> KeecoDeviceAccess.runtime("bluetooth")
            "music.read" -> KeecoDeviceAccess.runtime("music")
            // The system ignores a request for precise location that does not also ask for approximate.
            "wifi.read" -> arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
            else -> emptyArray()
        }
    private fun has(permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    // A delegated query can ask for a first read grant. It cannot expand a partial grant or repeat a system denial.
    fun firstReadPermissions(): Array<String> {
        val group = when (action) {
            "calendar.read", "calendars.read" -> "calendar"
            "contacts.read" -> "contacts"
            "photos.read", "albums.read" -> "photos"
            "location.read" -> "location"
            else -> return emptyArray()
        }
        return if (KeecoDeviceAccess.state(context, group) == "not-determined") needed else emptyArray()
    }

    fun readPermission(): String? = when (action) {
        "calendar.read", "calendars.read" -> if (emptyCalendarScope) null else Manifest.permission.READ_CALENDAR
        "contacts.read" -> Manifest.permission.READ_CONTACTS
        "location.read" -> if (!approximate && has(Manifest.permission.ACCESS_FINE_LOCATION))
            Manifest.permission.ACCESS_FINE_LOCATION else Manifest.permission.ACCESS_COARSE_LOCATION
        else -> null
    }
    override val permissions: Array<String>
        get() = needed
    override val granted: Boolean
        get() = when (action) {
            "systemNotifications.read" -> KeecoNotificationListener.granted(context)
            "usage.read" -> KeecoDeviceAccess.state(context, "usage") == "granted"
            "wifi.read" -> has(Manifest.permission.ACCESS_FINE_LOCATION)
            "notification.schedule" -> NotificationManagerCompat.from(context).areNotificationsEnabled()
            "photos.read", "albums.read", "photo.fetch" -> KeecoDeviceAccess.visualMedia(context).filter(requestedKind) != null
            else -> needed.isEmpty() || if (writes) needed.all(::has) else needed.any(::has)
        }
    override val refusal: String
        get() = when (action) {
            "systemNotifications.read" -> "系统设置里还没有给 KeeCo 打开“通知使用权”。"
            "usage.read" -> "系统设置里还没有给 KeeCo 打开“使用情况访问权限”。"
            "photos.read", "albums.read", "photo.fetch" -> "当前系统授权未包含本次请求的照片或视频。"
            "wifi.read" -> "系统只在允许 KeeCo 使用精确位置时给出 Wi-Fi 的名称。"
            else -> "系统设置里没有允许 KeeCo 使用" + when (action) {
                "contacts.read", "contact.create" -> "通讯录"
                "location.read" -> "位置"
                "sms.read", "mms.read" -> "短信"
                "calls.read" -> "通话记录"
                "bluetooth.read" -> "附近的设备"
                "music.read" -> "音乐和音频"
                else -> "通知"
            } + "。"
        }
    override val settings: Intent
        get() = when (action) {
            "systemNotifications.read" -> KeecoDeviceAccess.settings(context, "notification-access")
            "usage.read" -> KeecoDeviceAccess.settings(context, "usage")
            else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
        }
    override val handoff: Intent? get() = null

    override fun perform(): JSONObject {
        if (emptyCalendarScope) return JSONObject().put("records", JSONArray())
        check(granted)
        val resolver = context.contentResolver
        return when (action) {
            "status.read" -> JSONObject().put("data", status())
            "location.read" -> JSONObject().put("data", locate())
            "notification.schedule" -> JSONObject().put("ref", KeecoDeviceNotifications.schedule(context, account, at!!, label!!, body.orEmpty(), beforeWrite, continueWrite))
            "alarms.read" -> slice(KeecoDeviceNotifications.alarms(context, account).map { JSONObject().put("ref", it.first).put("at", stamp(it.second)).put("state", "scheduled") })
            "alarm.cancel" -> { if (!KeecoDeviceNotifications.cancel(context, account, ref!!, true)) throw Refused("alarm_unavailable"); JSONObject() }
            "calendar.read" -> {
                val uri = CalendarContract.Instances.CONTENT_URI.buildUpon().also { ContentUris.appendId(it, start!!); ContentUris.appendId(it, end!!) }.build()
                val columns = arrayOf(CalendarContract.Instances.EVENT_ID, CalendarContract.Instances.BEGIN, CalendarContract.Instances.END, CalendarContract.Instances.ALL_DAY, CalendarContract.Instances.TITLE, CalendarContract.Instances.EVENT_LOCATION, CalendarContract.Instances.DESCRIPTION, CalendarContract.Instances.CALENDAR_DISPLAY_NAME)
                val within = calendars?.let { CalendarContract.Instances.CALENDAR_ID + " IN (" + it.joinToString(",") + ")" }
                page(resolver.query(uri, columns, within, null, CalendarContract.Instances.BEGIN + " ASC, " + CalendarContract.Instances.EVENT_ID + " ASC")) {
                    JSONObject().put("ref", "${it.getLong(0)}|${it.getLong(1)}").put("calendar", clip(it.getString(7), 500)).put("title", clip(it.getString(4), 500))
                        .put("startsAt", stamp(it.getLong(1))).put("endsAt", stamp(it.getLong(2))).put("allDay", it.getInt(3) != 0)
                        .put("location", clip(it.getString(5), 500)).put("notes", clip(it.getString(6), 2000))
                }
            }
            "calendars.read" -> page(resolver.query(CalendarContract.Calendars.CONTENT_URI, arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, CalendarContract.Calendars.ACCOUNT_NAME), null, null, CalendarContract.Calendars._ID + " ASC")) {
                JSONObject().put("ref", "calendar:" + it.getLong(0)).put("title", clip(it.getString(1), 500)).put("account", clip(it.getString(2), 500))
            }
            "contacts.read" -> contacts()
            "contact.create" -> KeecoContacts.create(context, name!!, organization, phones, emails, beforeWrite)
            "photos.read" -> {
                val taken = "COALESCE(datetaken, date_added * 1000)"
                val where = listOfNotNull(mediaFilter(),
                    start?.let { "$taken >= $it" }, end?.let { "$taken < $it" }, album?.let { "bucket_id = " + it.substring(6).toLong() }).joinToString(" AND ")
                if (countOnly) {
                    val count = resolver.query(files, arrayOf("_id"), where, null, null)?.use { it.count } ?: error("provider")
                    return JSONObject().put("records", JSONArray()).put("totalCount", count)
                }
                val columns = listOf("_id", "media_type", "datetaken", "date_added", "width", "height", "bucket_display_name") + (versions - "date_added") + (if (Build.VERSION.SDK_INT >= 29) listOf("duration") else emptyList()) + if (Build.VERSION.SDK_INT >= 30) listOf("is_favorite") else emptyList()
                page(resolver.query(files, columns.toTypedArray(), where, null, "$taken DESC, _id DESC")) {
                    val video = it.getInt(1) == 3
                    val duration = it.getColumnIndex("duration"); val favorite = it.getColumnIndex("is_favorite")
                    JSONObject().put("ref", photoRef(it.media(it.getLong(0), video))).put("takenAt", stamp((if (it.isNull(2)) it.getLong(3) * 1000 else it.getLong(2)).coerceIn(0, 4102444800000L)))
                        .put("width", it.getInt(4).coerceIn(0, 100000)).put("height", it.getInt(5).coerceIn(0, 100000))
                        .put("favorite", favorite >= 0 && it.getInt(favorite) != 0).put("screenshot", it.getString(6).orEmpty().contains("screenshot", true))
                        .put("kind", if (video) "video" else "photo").apply {
                            if (video && duration >= 0 && !it.isNull(duration)) put("durationSeconds", (it.getLong(duration) / 1000).coerceIn(0, 864000))
                        }
                }
            }
            "albums.read" -> {
                val albums = LinkedHashMap<Long, Pair<String, Int>>()
                (resolver.query(files, arrayOf("bucket_id", "bucket_display_name"), mediaFilter(), null, null) ?: error("provider")).use {
                    while (it.moveToNext()) { if (it.isNull(0)) continue; val id = it.getLong(0); albums[id] = (albums[id]?.first ?: it.getString(1).orEmpty()) to (albums[id]?.second ?: 0) + 1 }
                }
                slice(albums.entries.sortedWith(compareBy({ it.value.first }, { it.key })).map { JSONObject().put("ref", "album:" + it.key).put("title", clip(it.value.first, 500)).put("count", it.value.second) })
            }
            "sms.read" -> {
                val where = mutableListOf(Telephony.Sms.TYPE + " IN (" + Telephony.Sms.MESSAGE_TYPE_INBOX + "," + Telephony.Sms.MESSAGE_TYPE_SENT + ")")
                start?.let { where += Telephony.Sms.DATE + " >= $it" }; end?.let { where += Telephony.Sms.DATE + " < $it" }
                if (number != null) where += Telephony.Sms.ADDRESS + " LIKE ? ESCAPE '\\'"
                val match = number?.let { arrayOf("%" + it.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%") }
                page(resolver.query(Telephony.Sms.CONTENT_URI, smsColumns, where.joinToString(" AND "), match, Telephony.Sms.DATE + " DESC, " + Telephony.Sms._ID + " DESC"),
                    if (serviceOnly) fun(row: Cursor): Boolean = KeecoServiceMessages.accepts(row.getString(1)) else null, ::smsRecord)
            }
            "mms.read" -> {
                // The multimedia store keeps seconds where the text store keeps milliseconds.
                val where = mutableListOf("msg_box IN (1,2)")
                start?.let { where += "date >= " + it / 1000 }; end?.let { where += "date < " + (it + 999) / 1000 }
                var peer: String? = null
                fun matches(row: Cursor): Boolean {
                    val addresses = KeecoServiceMessages.Peer(sent = row.getInt(4) == 2, serviceOnly)
                    val uri = Uri.parse("content://mms/${row.getLong(0)}/addr")
                    resolver.query(uri, arrayOf("address", "type"), null, null, null)?.use {
                        while (it.moveToNext()) addresses.add(it.getInt(1), it.getString(0))
                    } ?: return false
                    val found = addresses.result() ?: return false
                    if (number != null && !found.contains(number)) return false
                    peer = found
                    return true
                }
                page(resolver.query(Telephony.Mms.CONTENT_URI, arrayOf("_id", "date", "sub", "sub_cs", "msg_box"), where.joinToString(" AND "), null, "date DESC, _id DESC"),
                    ::matches) {
                    val id = it.getLong(0); val sent = it.getInt(4) == 2; val parts = mmsParts(context, id)
                    val subject = mmsSubject(it.getString(2), it.getInt(3))
                    JSONObject().put("ref", "mms:$id").put("number", clip(checkNotNull(peer), 100)).put("at", stamp((it.getLong(1) * 1000).coerceIn(0, 4102444800000L)))
                        .put("subject", clip(subject, 500)).put("body", clip(parts.first, 2000)).put("attachments", parts.second.coerceIn(0, 100)).put("direction", if (sent) "sent" else "received")
                }
            }
            "calls.read" -> {
                val where = listOfNotNull(start?.let { CallLog.Calls.DATE + " >= $it" }, end?.let { CallLog.Calls.DATE + " < $it" }).joinToString(" AND ").ifEmpty { null }
                page(resolver.query(CallLog.Calls.CONTENT_URI, callColumns, where, null, CallLog.Calls.DATE + " DESC"), record = ::callRecord)
            }
            "systemNotifications.read" -> slice(KeecoNotificationListener.connect(context).activeNotifications
                .filter { shown(context, it) && (app == null || it.packageName == app) && (apps == null || it.packageName in apps) }
                .sortedWith(compareByDescending<StatusBarNotification> { it.postTime }.thenBy { it.key })) { notificationRecord(context, it) }
            "apps.read" -> {
                val manager = context.packageManager
                slice(manager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
                    .filter { it.activityInfo.packageName != context.packageName && packageId.matches(it.activityInfo.packageName) }.distinctBy { it.activityInfo.packageName }
                    .map { it.activityInfo.packageName to clip(runCatching { it.loadLabel(manager) }.getOrNull() ?: it.activityInfo.packageName, 500) }
                    .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { item: Pair<String, String> -> item.second }.thenBy { it.first })) { JSONObject().put("ref", it.first).put("name", it.second) }
            }
            "wifi.read" -> JSONObject().put("data", wifi())
            "usage.read" -> {
                val used = context.getSystemService(UsageStatsManager::class.java).queryAndAggregateUsageStats(start!!, end!!).values
                    .filter { it.totalTimeInForeground >= 1000 }.sortedWith(compareByDescending<android.app.usage.UsageStats> { it.totalTimeInForeground }.thenBy { it.packageName })
                slice(used) { item ->
                    val label = runCatching { context.packageManager.getApplicationLabel(context.packageManager.getApplicationInfo(item.packageName, 0)) }.getOrNull()
                    JSONObject().put("ref", "usage:" + clip(item.packageName, 255)).put("app", clip(item.packageName, 255)).put("appName", clip(label ?: item.packageName, 500))
                        .put("foregroundSeconds", (item.totalTimeInForeground / 1000).coerceIn(0, 31L * 86400)).apply { if (item.lastTimeUsed in 1..4102444800000L) put("lastUsedAt", stamp(item.lastTimeUsed)) }
                }
            }
            "bluetooth.read" -> {
                @Suppress("MissingPermission") val bonded = context.getSystemService(BluetoothManager::class.java)?.adapter?.bondedDevices.orEmpty()
                slice(bonded.map { device ->
                    @Suppress("MissingPermission") val name = device.name.orEmpty()
                    @Suppress("MissingPermission") val major = device.bluetoothClass?.majorDeviceClass
                    // The hardware address identifies the device everywhere; only a digest of it leaves the phone.
                    val digest = MessageDigest.getInstance("SHA-256").digest(device.address.toByteArray()).take(8).joinToString("") { "%02x".format(it) }
                    JSONObject().put("ref", "bluetooth:$digest").put("name", KeecoBluetoothData.name(name, 500)).put("kind", when (major) {
                        BluetoothClass.Device.Major.AUDIO_VIDEO -> "audio"
                        BluetoothClass.Device.Major.COMPUTER -> "computer"
                        BluetoothClass.Device.Major.PHONE -> "phone"
                        BluetoothClass.Device.Major.WEARABLE -> "wearable"
                        BluetoothClass.Device.Major.PERIPHERAL -> "input"
                        else -> "other"
                    })
                }.sortedBy { it.getString("name") + it.getString("ref") })
            }
            "music.read" -> {
                val like = query?.let { "%" + it.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%" }
                val where = MediaStore.Audio.Media.IS_MUSIC + " != 0" + if (like == null) "" else " AND (" + listOf(MediaStore.Audio.Media.TITLE, MediaStore.Audio.Media.ARTIST, MediaStore.Audio.Media.ALBUM).joinToString(" OR ") { "$it LIKE ? ESCAPE '\\'" } + ")"
                page(resolver.query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, arrayOf(MediaStore.Audio.Media._ID, MediaStore.Audio.Media.TITLE, MediaStore.Audio.Media.ARTIST, MediaStore.Audio.Media.ALBUM, MediaStore.Audio.Media.DURATION),
                    where, like?.let { arrayOf(it, it, it) }, MediaStore.Audio.Media.TITLE + " COLLATE NOCASE ASC, " + MediaStore.Audio.Media._ID + " ASC")) {
                    fun known(value: String?) = clip(value?.takeIf { it != MediaStore.UNKNOWN_STRING }, 500)
                    JSONObject().put("ref", "audio:" + it.getLong(0)).put("title", clip(it.getString(1), 500)).put("artist", known(it.getString(2))).put("album", known(it.getString(3)))
                        .put("durationSeconds", (it.getLong(4) / 1000).coerceIn(0, 864000))
                }
            }
            else -> error("action")
        }
    }

    /** One page of the rows that `keep` lets through; the cursor counts kept rows only. */
    private fun page(cursor: Cursor?, keep: ((Cursor) -> Boolean)? = null, record: (Cursor) -> JSONObject): JSONObject = (cursor ?: error("provider")).use {
        val records = JSONArray()
        if (keep == null) {
            require(offset <= it.count)
            if (it.moveToPosition(offset)) do { records.put(record(it)) } while (records.length() < limit && it.moveToNext())
            return JSONObject().put("records", records).apply {
                if (action == "photos.read") put("totalCount", it.count)
                if (offset + limit < it.count) put("cursor", (offset + limit).toString())
            }
        }
        var kept = 0
        while (it.moveToNext()) {
            if (!keep(it)) continue
            if (kept >= offset + limit) return JSONObject().put("records", records).put("cursor", (offset + limit).toString())
            if (kept++ >= offset) records.put(record(it))
        }
        require(offset <= kept)
        JSONObject().put("records", records)
    }
    private fun slice(all: List<JSONObject>): JSONObject = slice(all) { it }
    private fun <T> slice(all: List<T>, record: (T) -> JSONObject): JSONObject {
        require(offset <= all.size)
        val records = JSONArray()
        for (item in all.subList(offset, minOf(offset + limit, all.size))) records.put(record(item))
        return JSONObject().put("records", records).apply { if (offset + limit < all.size) put("cursor", (offset + limit).toString()) }
    }

    private fun contacts(): JSONObject {
        val resolver = context.contentResolver
        val lookup = phoneNumber != null
        val uri = if (name != null) Uri.withAppendedPath(ContactsContract.Contacts.CONTENT_FILTER_URI, Uri.encode(name))
        else if (lookup) Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(phoneNumber))
        else ContactsContract.Contacts.CONTENT_URI
        val id = if (lookup) ContactsContract.PhoneLookup.CONTACT_ID else ContactsContract.Contacts._ID
        val order = if (lookup) null else ContactsContract.Contacts.DISPLAY_NAME + " COLLATE LOCALIZED ASC, " + ContactsContract.Contacts._ID + " ASC"
        return page(resolver.query(uri, arrayOf(id, ContactsContract.Contacts.LOOKUP_KEY, ContactsContract.Contacts.DISPLAY_NAME), null, null, order)) { row ->
            val phones = JSONArray(); val emails = JSONArray(); var organization = ""
            val kinds = arrayOf(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE, ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE, ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE)
            resolver.query(ContactsContract.Data.CONTENT_URI, arrayOf(ContactsContract.Data.MIMETYPE, ContactsContract.Data.DATA1, ContactsContract.Data.DATA2, ContactsContract.Data.DATA3),
                ContactsContract.Data.CONTACT_ID + " = ? AND " + ContactsContract.Data.MIMETYPE + " IN (?,?,?)", arrayOf(row.getLong(0).toString(), *kinds), ContactsContract.Data._ID + " ASC")?.use { data ->
                while (data.moveToNext()) {
                    val value = data.getString(1).orEmpty()
                    if (value.isEmpty()) continue
                    when (data.getString(0)) {
                        kinds[0] -> if (phones.length() < 10) phones.put(JSONObject().put("label", clip(ContactsContract.CommonDataKinds.Phone.getTypeLabel(context.resources, data.getInt(2), data.getString(3)), 100)).put("value", clip(value, 100)))
                        kinds[1] -> if (emails.length() < 10) emails.put(JSONObject().put("label", clip(ContactsContract.CommonDataKinds.Email.getTypeLabel(context.resources, data.getInt(2), data.getString(3)), 100)).put("value", clip(value, 320)))
                        else -> if (organization.isEmpty()) organization = clip(value, 500)
                    }
                }
            }
            JSONObject().put("ref", clip(row.getString(1), 512)).put("name", clip(row.getString(2), 500)).put("organization", organization).put("phoneNumbers", phones).put("emailAddresses", emails)
        }
    }

    private fun mediaUri(id: Long, video: Boolean): Uri = ContentUris.withAppendedId(
        if (video) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
    private fun mediaUri(item: Media): Uri = mediaUri(item.id, item.video)

    // A selected photo can leave the limited grant or be replaced between listing and confirmation.
    private var previewVersion: Media? = null
    @Synchronized fun checkMedia() {
        val item = media ?: return
        if (!granted) throw Refused("permission_denied")
        val current = runCatching {
            context.contentResolver.query(mediaUri(item), versions.toTypedArray(), null, null, null)?.use {
                if (it.count == 1 && it.moveToFirst()) it.media(item.id, item.video) else null
            }
        }.getOrNull() ?: throw Refused("data_unavailable")
        if (previewOnly && previewVersion == null && item.sameItem(current)) previewVersion = current
        if (current != (previewVersion ?: item)) throw Refused("data_unavailable")
    }
    /** The photo at no more than `edge` pixels on its longer side, upright. */
    @RequiresApi(28)
    private fun bitmap(edge: Int): Bitmap {
        return ImageDecoder.decodeBitmap(ImageDecoder.createSource(context.contentResolver, mediaUri(media ?: error("photo")))) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val longest = maxOf(info.size.width, info.size.height)
            if (longest > edge) decoder.setTargetSize(maxOf(1, info.size.width * edge / longest), maxOf(1, info.size.height * edge / longest))
        }
    }
    private var reviewed: KeecoMediaReview? = null
    override fun preview(): Bitmap? {
        val item = media ?: return null
        if (Build.VERSION.SDK_INT < 28) return null
        reviewed = null
        val file = fetch(item)
        return KeecoMediaReview.preview(file).also {
            checkMedia()
            reviewed = KeecoMediaReview(file)
        }
    }
    override fun handover(): KeecoDeviceFile? {
        val item = media ?: return null
        if (Build.VERSION.SDK_INT < 28) throw Refused("unsupported_os")
        if (previewOnly) return fetch(item)
        val review = reviewed ?: throw Refused("data_unavailable")
        reviewed = null
        val file = fetch(item)
        if (!review.matches(file)) throw Refused("target_changed")
        return file
    }

    @RequiresApi(28)
    private fun fetch(item: Media): KeecoDeviceFile {
        checkMedia()
        if (!item.video) {
            val image = bitmap(2048)
            try { return KeecoDeviceFile(ByteArrayOutputStream().also { check(image.compress(Bitmap.CompressFormat.JPEG, 85, it)) }.toByteArray(), "image/jpeg", "photo.jpg").also { checkMedia() } } finally { image.recycle() }
        }
        val resolver = context.contentResolver
        val (size, type, title) = resolver.query(mediaUri(item), arrayOf(MediaStore.Video.Media.SIZE, MediaStore.Video.Media.MIME_TYPE, MediaStore.Video.Media.DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) Triple(it.getLong(0), it.getString(1).orEmpty(), it.getString(2).orEmpty()) else null } ?: throw Refused("media_unavailable_or_too_large")
        if (size !in 1..LIMIT || type !in setOf("video/mp4", "video/quicktime", "video/3gpp", "video/webm")) throw Refused("media_unavailable_or_too_large")
        val bytes = resolver.openInputStream(mediaUri(item))?.use { KeecoDeviceAccess.bounded(it) } ?: throw Refused("media_unavailable_or_too_large")
        check(bytes.size.toLong() == size)
        checkMedia()
        return KeecoDeviceFile(bytes, type, clip(title.ifEmpty { "video" }, 180))
    }

    private fun wifi(): JSONObject {
        val current = KeecoWifiConnection.read(context, withName = true)
        return JSONObject().put("connected", current.connected).apply {
            current.name?.let { put("name", clip(it, 100)) }
        }
    }

    private fun status(): JSONObject {
        val battery = context.getSystemService(BatteryManager::class.java)
        val power = context.getSystemService(PowerManager::class.java)
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        val network = connectivity.getNetworkCapabilities(connectivity.activeNetwork)
        val level = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val thermal = if (Build.VERSION.SDK_INT >= 29) power.currentThermalStatus else PowerManager.THERMAL_STATUS_NONE
        return JSONObject().apply { if (level in 0..100) put("batteryPercent", level) }
            .put("charging", battery.isCharging).put("lowPowerMode", power.isPowerSaveMode)
            .put("network", when {
                network == null -> "none"
                network.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                network.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                network.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "wired"
                else -> "other"
            })
            .put("networkMetered", network != null && connectivity.isActiveNetworkMetered)
            .put("thermal", when {
                thermal <= PowerManager.THERMAL_STATUS_LIGHT -> "nominal"
                thermal == PowerManager.THERMAL_STATUS_MODERATE -> "fair"
                thermal == PowerManager.THERMAL_STATUS_SEVERE -> "serious"
                else -> "critical"
            })
            .put("timeZone", clip(TimeZone.getDefault().id, 100)).put("locale", clip(Locale.getDefault().toLanguageTag(), 100))
            .put("model", clip(Build.MANUFACTURER + " " + Build.MODEL, 100)).put("system", clip("Android " + Build.VERSION.RELEASE, 100))
    }

    private fun locate(): JSONObject {
        val manager = context.getSystemService(LocationManager::class.java)
        val precise = !approximate && context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val provider = listOfNotNull(if (Build.VERSION.SDK_INT >= 31) LocationManager.FUSED_PROVIDER else null, LocationManager.NETWORK_PROVIDER, if (precise) LocationManager.GPS_PROVIDER else null)
            .firstOrNull { runCatching { manager.isProviderEnabled(it) }.getOrDefault(false) } ?: error("provider")
        val located = CountDownLatch(1); var found: Location? = null
        val cancel = android.os.CancellationSignal()
        LocationManagerCompat.getCurrentLocation(manager, provider, cancel, { it.run() }) { found = it; located.countDown() }
        if (!located.await(20, TimeUnit.SECONDS)) cancel.cancel()
        val location = found ?: error("location")
        if (!granted) throw Refused("permission_denied")
        // Android may return a precise fused fix due to a previous grant. Bound it before
        // geocoding, which can run outside this process.
        val fix = KeecoLocationFix.limit(location.latitude, location.longitude,
            if (location.hasAccuracy()) location.accuracy.toDouble() else 0.0,
            precise && has(Manifest.permission.ACCESS_FINE_LOCATION))
        @Suppress("DEPRECATION") val place = if (!Geocoder.isPresent()) null else runCatching {
            Geocoder(context, Locale.getDefault()).getFromLocation(fix.latitude, fix.longitude, 1)?.firstOrNull()?.let { address ->
                val district = listOfNotNull(address.adminArea, address.locality, address.subLocality).distinct().joinToString("")
                if (!fix.precise) district else address.getAddressLine(0) ?: (district + address.thoroughfare.orEmpty())
            }
        }.getOrNull()
        return JSONObject().put("latitude", fix.latitude).put("longitude", fix.longitude)
            .put("accuracyMeters", fix.accuracyMeters)
            .put("place", clip(place, 500)).put("capturedAt", stamp(location.time.coerceIn(0, 4102444800000L)))
    }
}

/** Notifications and alarms the person asked for at a later time. Only those still pending are
 *  kept, so that a restart of the phone can arm them again. */
internal object KeecoDeviceNotifications {
    val scoped = setOf("alarm.cancel", "alarms.read", "notification.schedule", "notifications.read", "notification.cancel")
    private const val CHANNEL = "keeco-device"
    private const val RINGING = "keeco-alarm"
    private const val ACTION = "ac.cn.tlaic.keeco.DEVICE_NOTIFICATION"
    const val DISMISS = "ac.cn.tlaic.keeco.DEVICE_ALARM_DISMISS"
    private fun preferences(context: Context) = context.getSharedPreferences("keeco-device-notifications", Context.MODE_PRIVATE)
    private fun pending(context: Context) = JSONObject(preferences(context).getString("pending", "{}") ?: "{}")
    private fun save(context: Context, rows: JSONObject) { check(preferences(context).edit().putString("pending", rows.toString()).commit()) }
    private fun alarm(context: Context, key: String, action: String = ACTION) = PendingIntent.getBroadcast(context, 0, Intent(context, KeecoDeviceNotificationReceiver::class.java).setAction(action).setData(Uri.parse("keeco-device://notification/$key")), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    private fun open(context: Context, key: String) = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let { PendingIntent.getActivity(context, key.hashCode(), it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE) }

    /** New schedules are notifications only. Keep bare UUIDs reserved for pre-existing alarms. */
    @Synchronized fun schedule(context: Context, account: String, at: Long, title: String, body: String, beforeWrite: () -> Unit, continueWrite: () -> Unit): String {
        require(account.isNotBlank())
        val rows = pending(context)
        check(rows.length() < 60)
        val key = "keeco.device." + UUID.randomUUID()
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled())
            throw KeecoDeviceData.Refused("permission_denied")
        rows.put(key, JSONObject().put("account", account).put("at", at).put("title", title).put("body", body).put("rings", false))
        if (at <= System.currentTimeMillis()) throw KeecoDeviceData.Refused("target_changed")
        beforeWrite()
        try {
            save(context, rows)
            check(at > System.currentTimeMillis() && NotificationManagerCompat.from(context).areNotificationsEnabled())
            continueWrite()
            arm(context, key, at, false)
        } catch (error: Exception) {
            rows.remove(key)
            save(context, rows)
            throw error
        }
        return key
    }
    // Without exact alarms the system may hold a notification back for ten minutes or more.
    private fun arm(context: Context, key: String, at: Long, rings: Boolean) {
        val manager = context.getSystemService(AlarmManager::class.java)
        val exact = Build.VERSION.SDK_INT < 31 || manager.canScheduleExactAlarms()
        if (rings && exact) manager.setAlarmClock(AlarmManager.AlarmClockInfo(at, open(context, key)), alarm(context, key))
        else if (exact) manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm(context, key))
        else manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm(context, key))
    }
    @Synchronized fun pendingKeys(context: Context): List<String> = pending(context).keys().asSequence().toList()
    /** Pending alarms as reference, time and label, soonest first. */
    @Synchronized fun alarms(context: Context, account: String): List<Triple<String, Long, String>> = pending(context).let { rows ->
        rows.keys().asSequence().filter { matches(rows.optJSONObject(it), account, true) }.map { Triple(it, rows.getJSONObject(it).getLong("at"), rows.getJSONObject(it).getString("title")) }.sortedWith(compareBy({ it.second }, { it.first })).toList()
    }
    // Unscoped historical entries may still ring, but no account can claim them.
    private fun matches(row: JSONObject?, account: String, rings: Boolean) =
        account.isNotBlank() && row?.opt("account") == account && row.opt("rings") == rings

    @Synchronized fun notifications(context: Context, account: String): List<JSONObject> {
        val rows = pending(context)
        return rows.keys().asSequence().filter { matches(rows.optJSONObject(it), account, false) }
            .sortedBy { rows.getJSONObject(it).getLong("at") }.map { key ->
                val row = rows.getJSONObject(key)
                JSONObject().put("ref", key).put("title", row.getString("title")).put("at", KeecoDeviceData.stamp(row.getLong("at")))
            }.toList()
    }
    fun notification(context: Context, account: String, key: String): JSONObject =
        notifications(context, account).firstOrNull { it.getString("ref") == key }
            ?: throw KeecoDeviceData.Refused("notification_unavailable")
    @Synchronized fun cancel(context: Context, account: String, key: String, rings: Boolean): Boolean {
        val rows = pending(context)
        if (!matches(rows.optJSONObject(key), account, rings)) return false
        rows.remove(key); save(context, rows)
        context.getSystemService(AlarmManager::class.java).cancel(alarm(context, key))
        return true
    }
    fun dismiss(context: Context, key: String) = context.getSystemService(NotificationManager::class.java).cancel(key, 0)
    @Synchronized fun deliver(context: Context, key: String) {
        val rows = pending(context); val row = rows.optJSONObject(key) ?: return
        if (row.getLong("at") > System.currentTimeMillis() + 1000) return
        rows.remove(key); save(context, rows)
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        val rings = row.optBoolean("rings")
        val sound = Settings.System.DEFAULT_ALARM_ALERT_URI
        if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(
            if (rings) NotificationChannel(RINGING, "闹钟", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(sound, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()); enableVibration(true)
            } else NotificationChannel(CHANNEL, "定时通知", NotificationManager.IMPORTANCE_DEFAULT))
        val builder = NotificationCompat.Builder(context, if (rings) RINGING else CHANNEL).setSmallIcon(context.applicationInfo.icon).setContentTitle(row.getString("title"))
            .setContentText(row.getString("body").ifEmpty { null }).setContentIntent(open(context, key) ?: return).setAutoCancel(true).setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        if (rings) builder.setCategory(NotificationCompat.CATEGORY_ALARM).setPriority(NotificationCompat.PRIORITY_MAX).setSound(sound, AudioManager.STREAM_ALARM)
            .setTimeoutAfter(180000).addAction(0, "关闭", alarm(context, key, DISMISS))
        // An alarm keeps sounding until the person answers it or its three minutes run out.
        manager.notify(key, 0, builder.build().apply { if (rings) flags = flags or Notification.FLAG_INSISTENT })
    }
    @Synchronized fun restore(context: Context) {
        val rows = pending(context)
        for (key in rows.keys()) rows.getJSONObject(key).let { arm(context, key, it.getLong("at"), it.optBoolean("rings")) }
    }
}

class KeecoDeviceNotificationReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) KeecoDeviceNotifications.restore(context)
        else if (intent.action == "ac.cn.tlaic.keeco.DEVICE_NOTIFICATION") intent.data?.lastPathSegment?.let { KeecoDeviceNotifications.deliver(context, it) }
        else if (intent.action == KeecoDeviceNotifications.DISMISS) intent.data?.lastPathSegment?.let { KeecoDeviceNotifications.dismiss(context, it) }
    }
}

/** What arrived since the trusted host last asked, for the sources the person subscribed to in KeeCo.
 *  A pull never asks the system for anything: a source KeeCo is not allowed to read gives nothing. */
internal object KeecoDeviceSignals {
    // A dialer, SMS handler or assistant can inherit communication grants. Do not reuse them for subscriptions.
    // Public Android APIs do not expose GRANTED_BY_ROLE; sample the grants at the role transition.
    @Synchronized fun communicationSignalsPaused(app: Context): Boolean = Build.VERSION.SDK_INT >= 29 && runCatching {
        val roles = app.getSystemService(RoleManager::class.java)
        if (roles.isRoleHeld(RoleManager.ROLE_ASSISTANT) || roles.isRoleHeld(RoleManager.ROLE_DIALER) ||
            roles.isRoleHeld(RoleManager.ROLE_SMS)) return@runCatching true
        val screening = roles.isRoleHeld(RoleManager.ROLE_CALL_SCREENING)
        val grants = (if (app.checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED) 1 else 0) or
            (if (app.checkSelfPermission(Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED) 2 else 0)
        val store = app.getSharedPreferences("keeco-screening-permissions", Context.MODE_PRIVATE)
        val before = store.getInt("before", -1)
        val prior = store.getInt("added", -1)
        val added = KeecoCallScreeningRules.addedGrants(before, prior, grants, screening)
        if (added != prior || !screening && before != grants) {
            store.edit {
                if (!screening) putInt("before", grants)
                putInt("added", added)
            }
        }
        added > 0
    }.getOrDefault(true)

    private fun allowed(context: Context?, permission: String) = context != null &&
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED &&
        !communicationSignalsPaused(context)

    fun recheckCommunication(context: Context?, data: JSONObject) {
        if (!allowed(context, Manifest.permission.READ_SMS)) data.put("sms", JSONArray())
        if (!allowed(context, Manifest.permission.READ_CALL_LOG)) data.put("calls", JSONArray())
    }

    fun recheck(context: Context?, data: JSONObject, ticket: KeecoNotificationListener.Ticket) {
        recheckCommunication(context, data)
        for (source in listOf("sms", "calls", "notifications")) {
            if (context == null || !KeecoNotificationListener.authorized(context, ticket, source))
                data.put(source, JSONArray())
        }
    }

    fun pull(context: Context, input: JSONObject, ticket: KeecoNotificationListener.Ticket): JSONObject {
        check(KeecoNotificationListener.current(ticket))
        fun since(source: JSONObject) = source.getLong("sinceMs").also { require(it in 0..4102444800000L) }
        val sms = JSONArray(); val calls = JSONArray()
        if (input.has("sms")) {
            val source = input.getJSONObject("sms"); val from = since(source); val serviceOnly = if (source.has("serviceOnly")) source.get("serviceOnly") as Boolean else false
            if (KeecoNotificationListener.authorized(context, ticket, "sms") &&
                allowed(context, Manifest.permission.READ_SMS)) context.contentResolver.query(Telephony.Sms.CONTENT_URI, KeecoDeviceData.smsColumns,
                Telephony.Sms.TYPE + " = " + Telephony.Sms.MESSAGE_TYPE_INBOX + " AND " + Telephony.Sms.DATE + " >= $from", null, Telephony.Sms.DATE + " ASC, " + Telephony.Sms._ID + " ASC")?.use {
                while (sms.length() < 100 && it.moveToNext()) if (!serviceOnly || KeecoServiceMessages.accepts(it.getString(1))) sms.put(KeecoDeviceData.smsRecord(it))
            }
        }
        if (input.has("calls")) {
            check(KeecoNotificationListener.current(ticket))
            val from = since(input.getJSONObject("calls"))
            if (KeecoNotificationListener.authorized(context, ticket, "calls") &&
                allowed(context, Manifest.permission.READ_CALL_LOG)) context.contentResolver.query(CallLog.Calls.CONTENT_URI, KeecoDeviceData.callColumns,
                CallLog.Calls.TYPE + " = " + CallLog.Calls.MISSED_TYPE + " AND " + CallLog.Calls.DATE + " >= $from", null, CallLog.Calls.DATE + " ASC, " + CallLog.Calls._ID + " ASC")?.use {
                while (calls.length() < 100 && it.moveToNext()) calls.put(KeecoDeviceData.callRecord(it))
            }
        }
        return JSONObject().put("sms", sms).put("calls", calls)
            .put("notifications", KeecoNotificationListener.pull(context, ticket))
    }
}
