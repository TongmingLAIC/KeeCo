package ac.cn.tlaic.keeco

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.Settings
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

internal class KeecoEventCreation(
    private val host: Context, input: JSONObject, private val beginWrite: () -> Unit
) : KeecoDeviceOperation {
    companion object {
        private const val DAY = 86400000L
        private val allowed = setOf("title", "startAt", "endAt", "startMs", "endMs", "notes", "location", "allDay", "chooseOnDevice")
        private val identity = arrayOf(Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME,
            Calendars.ACCOUNT_TYPE, Calendars.OWNER_ACCOUNT, Calendars.CALENDAR_ACCESS_LEVEL, Calendars.SYNC_EVENTS,
            Calendars.DELETED)
        private const val writable = "${Calendars.CALENDAR_ACCESS_LEVEL} >= ${Calendars.CAL_ACCESS_CONTRIBUTOR}" +
            " AND ${Calendars.SYNC_EVENTS} = 1 AND ${Calendars.DELETED} = 0"
        private val recurrence = listOf(Events.RRULE, Events.RDATE, Events.ORIGINAL_ID, Events.ORIGINAL_SYNC_ID,
            Events.ORIGINAL_INSTANCE_TIME, Events.EXRULE, Events.EXDATE)

        // CalendarContract stores all-day dates at UTC midnight. The supplied offsets must
        // never move an all-day entry to the previous or next calendar date.
        fun midnight(at: String?, millis: Long): Long {
            if (at == null) return millis.also { require(it % DAY == 0L) }
            val match = requireNotNull(Regex("""^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$""").matchEntire(at))
            val (day, offset) = match.destructured
            val utc = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
                isLenient = false
            }
            val value = requireNotNull(utc.parse(day))
            val minutes = if (offset == "Z") 0 else (offset.substring(1, 3).toInt() * 60 +
                offset.takeLast(2).toInt()) * if (offset.first() == '-') -1 else 1
            require(utc.format(value) == day && millis == value.time - minutes * 60000L)
            return value.time
        }

        fun validInterval(start: Long, end: Long) =
            start >= 0 && end <= 4102444800000L && end > start && end - start <= 31 * DAY

        fun needsChoice(count: Int, requested: Boolean) = count != 1 || requested

        private val unsafe = Regex("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]")
        fun caption(value: String?) = value.orEmpty().replace(unsafe, " ").trim()
    }

    override val title = "新建日程"
    override val confirms = true
    override val permissions = arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
    override val granted get() = permissions.all { host.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
    override val refusal = "选择日历并保存日程需要系统日历读写权限。"
    override val settings get() = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", host.packageName, null))
    override val handoff: Intent? get() = null
    override val scope = "将写入所选日历，可能同步到该账号的其他设备。"

    private val resolver = host.contentResolver
    private val requested = input.has("chooseOnDevice")
    private val whole = input.opt("allDay") == true
    private val zone = if (whole) TimeZone.getTimeZone("UTC") else TimeZone.getDefault()
    private val start: Long
    private val end: Long
    private val label = (input.get("title") as String).also { require(it.isNotBlank() && it.length <= 500) }
    private val notes = if (input.has("notes")) (input.get("notes") as String).also { require(it.length <= 2000) } else ""
    private val place = if (input.has("location")) (input.get("location") as String).also { require(it.length <= 500) } else ""

    init {
        require(input.keys().asSequence().all { it in allowed })
        require(!requested || input.opt("chooseOnDevice") == true)
        require(!input.has("allDay") || input.opt("allDay") is Boolean)
        fun instant(field: String) = (input.get(field) as Number).also { require(it is Int || it is Long) }.toLong()
        val first = instant("startMs")
        val last = instant("endMs")
        require(validInterval(first, last))
        require(!whole || input.has("startAt") == input.has("endAt"))
        start = if (whole) midnight(input.opt("startAt")?.let { it as String }, first) else first
        end = if (whole) midnight(input.opt("endAt")?.let { it as String }, last) else last
        require(validInterval(start, end))
    }

    private fun period(): String {
        fun format(pattern: String, ms: Long) = SimpleDateFormat(pattern, Locale.getDefault())
            .apply { timeZone = zone }.format(Date(ms))
        val first = format("yyyy-MM-dd", start)
        val last = format("yyyy-MM-dd", if (whole) end - 1 else end)
        if (whole) return (if (first == last) first else "$first 至 $last") + "（全天）"
        val time = when {
            start % 1000 != 0L || end % 1000 != 0L -> "HH:mm:ss.SSS"
            start % 60000 != 0L || end % 60000 != 0L -> "HH:mm:ss"
            else -> "HH:mm"
        }
        val second = if (first == last) "" else "$last "
        return "$first " + format(time, start) + " – " + second + format(time, end)
    }

    val review get() = KeecoRecordChange.Review(label, buildList {
        add(KeecoRecordChange.Field("时间", period()))
        if (place.isNotEmpty()) add(KeecoRecordChange.Field("地点", place))
        if (notes.isNotEmpty()) add(KeecoRecordChange.Field("备注", notes))
    })

    private data class Target(val row: Map<String, String?>) {
        val id = requireNotNull(row[Calendars._ID]).toLong().also { require(it > 0) }
        val name = caption(row[Calendars.CALENDAR_DISPLAY_NAME]).ifBlank { "未命名日历 #$id" }
        val account = caption(row[Calendars.ACCOUNT_NAME]).ifBlank {
            caption(row[Calendars.OWNER_ACCOUNT]).ifBlank { "账号未提供 · #$id" }
        }
    }

    private fun targets() = checkNotNull(resolver.query(Calendars.CONTENT_URI, identity, writable, null,
        "${Calendars._ID} ASC")).use { rows ->
        buildList {
            while (rows.moveToNext()) {
                val row = identity.associateWith { rows.getString(rows.getColumnIndexOrThrow(it)) }
                check(row[Calendars.DELETED] == "0" && row[Calendars.SYNC_EVENTS] == "1" &&
                    requireNotNull(row[Calendars.CALENDAR_ACCESS_LEVEL]).toInt() >= Calendars.CAL_ACCESS_CONTRIBUTOR)
                add(Target(row))
            }
        }.also { list -> check(list.distinctBy { it.id }.size == list.size) }
    }

    private lateinit var options: List<Target>
    private var selected: Target? = null
    val requiresChoice get() = needsChoice(options.size, requested)
    val choices get() = options.map { item ->
        val ambiguous = options.any { it !== item && it.name == item.name && it.account == item.account }
        item.name to if (ambiguous) "${item.account} · #${item.id}" else item.account
    }

    fun prepare(approved: Boolean): Boolean {
        check(!::options.isInitialized)
        if (!granted) refuse("permission_denied")
        options = try { targets() } catch (_: Exception) { refuse("calendar_unavailable") }
        if (options.isEmpty()) refuse("calendar_unavailable")
        if (!requiresChoice) selected = options.single()
        return !requiresChoice && approved
    }

    fun select(index: Int) { selected = options[index] }

    private fun refuse(code: String): Nothing = throw KeecoDeviceData.Refused(code)

    override fun perform(): JSONObject {
        val target = selected ?: refuse("target_changed")
        selected = null
        if (!granted) refuse("permission_denied")
        val live = try { targets() } catch (_: Exception) { refuse("calendar_unavailable") }
        if (target !in live || !requiresChoice && live.size != 1 || !whole && zone.id != TimeZone.getDefault().id)
            refuse("target_changed")

        // Assert the reviewed account and write permission inside the same provider batch.
        val checkTarget = ContentProviderOperation.newAssertQuery(Calendars.CONTENT_URI)
            .withSelection("${Calendars._ID} = ?", arrayOf(target.id.toString())).withExpectedCount(1)
            .apply { target.row.forEach { (key, value) -> withValue(key, value) } }.build()
        val values = ContentValues().apply {
            put(Events.CALENDAR_ID, target.id)
            put(Events.TITLE, label)
            put(Events.DTSTART, start)
            put(Events.DTEND, end)
            put(Events.EVENT_TIMEZONE, zone.id)
            put(Events.ALL_DAY, if (whole) 1 else 0)
            if (place.isNotEmpty()) put(Events.EVENT_LOCATION, place)
            if (notes.isNotEmpty()) put(Events.DESCRIPTION, notes)
        }
        val ops = arrayListOf(checkTarget)
        if (!requiresChoice) ops.add(ContentProviderOperation.newAssertQuery(Calendars.CONTENT_URI)
            .withSelection(writable, null).withExpectedCount(1).build())
        ops.add(ContentProviderOperation.newInsert(Events.CONTENT_URI).withValues(values).build())
        beginWrite()
        try {
            val results = resolver.applyBatch(CalendarContract.AUTHORITY, ops)
            check(results.size == ops.size)
            val uri = checkNotNull(results.last().uri)
            val id = ContentUris.parseId(uri)
            check(id > 0 && id.toString().length <= 18 && uri == ContentUris.withAppendedId(Events.CONTENT_URI, id))
            val columns = values.keySet() + recurrence + listOf(Events._ID, Events.DELETED, Events.STATUS,
                Events.EVENT_LOCATION, Events.DESCRIPTION)
            checkNotNull(resolver.query(uri, columns.toTypedArray(), null, null, null)).use { row ->
                check(row.count == 1 && row.moveToFirst())
                fun value(key: String) = row.getString(row.getColumnIndexOrThrow(key))
                check(value(Events._ID) == id.toString() && value(Events.DELETED) == "0")
                check(value(Events.STATUS) != Events.STATUS_CANCELED.toString() && recurrence.all { value(it).isNullOrEmpty() })
                check(values.keySet().all { value(it) == values.getAsString(it) })
                check(value(Events.EVENT_LOCATION).orEmpty() == place && value(Events.DESCRIPTION).orEmpty() == notes)
            }
            check(target in targets())
            return JSONObject().put("ref", "$id|$start")
        } catch (_: Exception) {
            refuse("write_unverified")
        }
    }
}
