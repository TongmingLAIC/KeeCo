package ac.cn.tlaic.keeco

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.OperationApplicationException
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.Email
import android.provider.ContactsContract.CommonDataKinds.Organization
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.Contacts
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.RawContacts
import android.provider.Settings
import android.telephony.PhoneNumberUtils
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** Capture the displayed record and bind the write to that exact provider snapshot. */
internal class KeecoRecordChange(private val context: Context, action: String, private val input: JSONObject,
                                private val beforeWrite: () -> Unit = {}) : KeecoDeviceOperation {
    companion object { val actions = listOf("event.update", "event.delete", "contact.update", "contact.delete") }
    private val event = action == "event.update" || action == "event.delete"
    private val delete = action == "contact.delete" || action == "event.delete"
    private val resolver = context.contentResolver
    private val ref = (input.opt("ref") as String).also { require(it.length in 1..512) }
    data class Field(val name: String, val value: String, val changed: Boolean = false)
    data class Review(val name: String, val fields: List<Field>)
    lateinit var review: Review
        private set
    private var applyReviewed: (() -> String)? = null
    override val title = when (action) {
        "event.update" -> "修改日程"
        "event.delete" -> "删除日程"
        "contact.delete" -> "删除联系人"
        else -> "更新联系人"
    }
    override val confirms = true
    override val permissions = if (event) arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
        else arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)
    override val granted get() = permissions.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
    override val refusal = if (event) "查看和修改日程需要系统日历权限。" else "查看和更新联系人需要通讯录权限。"
    override val settings get() = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
    override val handoff: Intent? get() = null

    override val scope: String get() {
        check(granted)
        return if (event) eventReview() else contactReview()
    }
    override fun perform(): JSONObject {
        check(granted)
        val commit = checkNotNull(applyReviewed)
        applyReviewed = null
        return try {
            val result = commit()
            JSONObject().apply { if (!delete) put("ref", result) }
        }
        catch (_: OperationApplicationException) { changed() }
    }
    private fun changed(): Nothing = throw KeecoDeviceData.Refused("target_changed")
    private fun field(name: String, max: Int): String? = if (input.has(name)) (input.get(name) as String).also { require(it.length <= max) } else null

    private fun row(uri: Uri, columns: List<String>, where: String? = null, args: Array<String>? = null): Map<String, String?> {
        return checkNotNull(resolver.query(uri, columns.toTypedArray(), where, args, null)).use { c ->
            check(c.count == 1 && c.moveToFirst())
            columns.associateWith { c.getString(c.getColumnIndexOrThrow(it)) }
        }
    }
    private fun assertSame(uri: Uri, snapshot: Map<String, String?>) =
        ContentProviderOperation.newAssertQuery(uri).apply {
            snapshot.forEach { (key, value) -> withValue(key, value) }
        }.withExpectedCount(1).build()

    private fun eventReview(): String {
        require(Regex("""[0-9]{1,18}\|[0-9]{1,13}""").matches(ref))
        val id = ref.substringBefore('|').toLong()
        val uri = ContentUris.withAppendedId(Events.CONTENT_URI, id)
        val columns = listOf(Events.CALENDAR_ID, Events.DTSTART, Events.DTEND, Events.TITLE, Events.DESCRIPTION,
            Events.EVENT_LOCATION, Events.EVENT_TIMEZONE, Events.ALL_DAY, Events.DELETED, Events.STATUS,
            Events.RRULE, Events.RDATE, Events.EXRULE, Events.EXDATE, Events.ORIGINAL_ID, Events.ORIGINAL_SYNC_ID,
            Events.ORIGINAL_INSTANCE_TIME, Events.ORGANIZER, Events.IS_ORGANIZER, Events.HAS_ATTENDEE_DATA)
        val snapshot = if (delete) columns + listOf(Events.DURATION, Events._SYNC_ID) else columns
        val record = row(uri, snapshot)
        val calendarUri = ContentUris.withAppendedId(Calendars.CONTENT_URI, record.getValue(Events.CALENDAR_ID)!!.toLong())
        val calendarFields = listOf(Calendars.ACCOUNT_NAME, Calendars.ACCOUNT_TYPE, Calendars.CALENDAR_DISPLAY_NAME,
            Calendars.OWNER_ACCOUNT, Calendars.CALENDAR_ACCESS_LEVEL, Calendars.DELETED)
        val calendar = row(calendarUri, calendarFields)
        val owner = calendar[Calendars.OWNER_ACCOUNT]
        check(calendar[Calendars.DELETED] == "0" && record[Events.DELETED] == "0")
        check(calendar.getValue(Calendars.CALENDAR_ACCESS_LEVEL)!!.toInt() >= Calendars.CAL_ACCESS_EDITOR)
        check(record[Events.STATUS] != Events.STATUS_CANCELED.toString() && record[Events.HAS_ATTENDEE_DATA] != "1")
        if (delete) return deleteReview(id, uri, record, calendarUri, calendar)
        check(record[Events.IS_ORGANIZER] != "0" && (record[Events.ORGANIZER].isNullOrBlank() || record[Events.ORGANIZER].equals(owner, true)))
        check(listOf(Events.RRULE, Events.RDATE, Events.EXRULE, Events.EXDATE, Events.ORIGINAL_ID, Events.ORIGINAL_SYNC_ID,
            Events.ORIGINAL_INSTANCE_TIME).all { record[it].isNullOrEmpty() })
        val begin = record.getValue(Events.DTSTART)!!.toLong()
        val end = record.getValue(Events.DTEND)!!.toLong()
        if (begin != ref.substringAfter('|').toLong()) changed()
        val allDay = record[Events.ALL_DAY] == "1"
        val date = SimpleDateFormat("yyyy-MM-dd", Locale.getDefault())
        if (allDay) date.timeZone = TimeZone.getTimeZone("UTC")
        fun period(a: Long, b: Long): String {
            if (allDay) return date.format(Date(a)) + " 至 " + date.format(Date(b - 1)) + "（全天）"
            val pattern = if (a % 60000L == 0L && b % 60000L == 0L) "HH:mm" else "HH:mm:ss"
            val clock = SimpleDateFormat(pattern, Locale.getDefault())
            val startDay = date.format(Date(a))
            val endDay = date.format(Date(b))
            val endDate = if (startDay == endDay) "" else endDay + " "
            return startDay + " " + clock.format(Date(a)) + " – " + endDate + clock.format(Date(b))
        }
        val values = ContentValues()
        val changes = mutableListOf<Field>()
        fun replace(key: String, title: String, value: String?) {
            if (value == null || value == record[key].orEmpty()) return
            values.put(key, value)
            if (key != Events.TITLE) changes += Field("原$title", record[key].orEmpty().ifEmpty { "无" })
            changes += Field("新$title", value.ifEmpty { "清空" }, true)
        }
        replace(Events.TITLE, "标题", field("title", 500)?.also { require(it.isNotBlank()) })
        replace(Events.EVENT_LOCATION, "地点", field("location", 500))
        replace(Events.DESCRIPTION, "备注", field("notes", 2000))
        require(input.has("startMs") == input.has("endMs"))
        var newStart = begin
        if (input.has("startMs")) {
            check(!allDay)
            newStart = input.getLong("startMs")
            val newEnd = input.getLong("endMs")
            require(newStart in 0..4102444800000L && newEnd in (newStart + 1)..minOf(4102444800000L, newStart + 31L * 86400000))
            if (newStart != begin || newEnd != end) {
                values.put(Events.DTSTART, newStart)
                values.put(Events.DTEND, newEnd)
                changes += Field("改为", period(newStart, newEnd), true)
            }
        }
        require(changes.isNotEmpty())
        fun noGuests() = ContentProviderOperation.newAssertQuery(CalendarContract.Attendees.CONTENT_URI)
            .withSelection(CalendarContract.Attendees.EVENT_ID + " = ?", arrayOf(id.toString())).withExpectedCount(0).build()
        val attendees = resolver.query(CalendarContract.Attendees.CONTENT_URI, arrayOf(CalendarContract.Attendees._ID),
            CalendarContract.Attendees.EVENT_ID + " = ?", arrayOf(id.toString()), null) ?: error("event")
        try { check(attendees.count == 0) } finally { attendees.close() }
        val ops = arrayListOf(
            assertSame(calendarUri, calendar), assertSame(uri, record), noGuests(),
            ContentProviderOperation.newUpdate(uri).withValues(values).withExpectedCount(1).build()
        )
        applyReviewed = {
            beforeWrite()
            resolver.applyBatch(CalendarContract.AUTHORITY, ops)
            val after = row(uri, columns)
            check(record.keys.all { key ->
                after[key].orEmpty() == (if (values.containsKey(key)) values.getAsString(key) else record[key]).orEmpty()
            })
            "$id|$newStart"
        }
        val source = listOfNotNull(calendar[Calendars.CALENDAR_DISPLAY_NAME], calendar[Calendars.ACCOUNT_NAME]).distinct().joinToString(" · ")
        review = Review(record[Events.TITLE].orEmpty().ifBlank { "无标题日程" },
            listOf(Field("日历", source), Field("原时间", period(begin, end))) + changes)
        return "仅更新这一条日程，其他内容保持不变。"
    }

    private fun deleteReview(id: Long, uri: Uri, record: Map<String, String?>,
                             calendarUri: Uri, calendar: Map<String, String?>): String {
        val begin = ref.substringAfter('|').toLong()
        val instances = CalendarContract.Instances.CONTENT_URI.buildUpon().apply {
            ContentUris.appendId(this, begin)
            ContentUris.appendId(this, begin + 1)
        }.build()
        val where = "${CalendarContract.Instances.EVENT_ID} = ? AND ${CalendarContract.Instances.BEGIN} = ?"
        val args = arrayOf(id.toString(), begin.toString())
        fun occurrenceEnd(): Long? = checkNotNull(resolver.query(instances,
            arrayOf(CalendarContract.Instances.END), where, args, null)).use {
            if (it.count == 0) null else {
                check(it.count == 1 && it.moveToFirst() && !it.isNull(0))
                it.getLong(0)
            }
        }
        val end = occurrenceEnd() ?: changed()
        val action = KeecoEventDeletion.plan(record, begin, end) ?: changed()
        val edit = when (action) {
            KeecoEventDeletion.Action.SINGLE -> ContentProviderOperation.newDelete(uri).withExpectedCount(1)
            KeecoEventDeletion.Action.CANCEL_INSTANCE ->
                ContentProviderOperation.newInsert(ContentUris.withAppendedId(Events.CONTENT_EXCEPTION_URI, id))
                    .withValue(Events.ORIGINAL_INSTANCE_TIME, begin)
                    .withValue(Events.STATUS, Events.STATUS_CANCELED)
            KeecoEventDeletion.Action.EXCLUDE_DATE -> {
                // A local calendar cannot insert a sync exception. Keep every recurrence field
                // when adding the exclusion so the provider can rebuild the same series.
                val values = ContentValues()
                for (key in listOf(Events.DTSTART, Events.DURATION, Events.RRULE, Events.RDATE,
                        Events.EXRULE, Events.EVENT_TIMEZONE, Events.ALL_DAY)) record[key]?.let { values.put(key, it) }
                values.put(Events.EXDATE, KeecoEventDeletion.exclude(record[Events.EXDATE], begin))
                ContentProviderOperation.newUpdate(uri).withValues(values).withExpectedCount(1)
            }
        }
        val ops = arrayListOf(assertSame(calendarUri, calendar), assertSame(uri, record), edit.build())
        val allDay = record[Events.ALL_DAY] == "1"
        val zone = if (allDay) TimeZone.getTimeZone("UTC") else TimeZone.getDefault()
        val format = SimpleDateFormat(if (allDay) "yyyy-MM-dd" else "yyyy-MM-dd HH:mm:ss Z", Locale.getDefault())
            .apply { timeZone = zone }
        val period = format.format(Date(begin)) + " – " + format.format(Date(if (allDay) end - 1 else end)) +
            if (allDay) "（全天）" else ""
        val source = listOf(calendar[Calendars.CALENDAR_DISPLAY_NAME], calendar[Calendars.ACCOUNT_NAME])
            .map { KeecoEventCreation.caption(it) }.filter { it.isNotBlank() }.distinct().joinToString(" · ")
        review = Review(KeecoEventCreation.caption(record[Events.TITLE]).ifBlank { "无标题日程" },
            listOf(Field("日历", source.ifEmpty { "未命名日历 #" + record[Events.CALENDAR_ID] }), Field("时间", period)))
        applyReviewed = {
            if ((!allDay && zone.id != TimeZone.getDefault().id) || occurrenceEnd() != end) changed()
            if (!granted) throw KeecoDeviceData.Refused("permission_denied")
            beforeWrite()
            val results = resolver.applyBatch(CalendarContract.AUTHORITY, ops)
            check(results.size == ops.size && occurrenceEnd() == null)
            if (action != KeecoEventDeletion.Action.SINGLE) {
                val after = row(uri, listOf(Events.DELETED, Events.RRULE, Events.RDATE, Events.DTSTART))
                check(after.all { (key, value) -> value == record[key] })
            }
            ""
        }
        return if (action == KeecoEventDeletion.Action.SINGLE) "仅删除这一条日程。" else "重复日程，只删除这一次。"
    }

    private data class ContactItem(
        val id: Long, val kind: String, val value: String, val type: String?, val label: String?
    )

    private fun contactItems(rawId: String): List<ContactItem> {
        val kinds = arrayOf(Phone.CONTENT_ITEM_TYPE, Email.CONTENT_ITEM_TYPE, Organization.CONTENT_ITEM_TYPE)
        val columns = arrayOf(Data._ID, Data.MIMETYPE, Data.DATA1, Data.DATA2, Data.DATA3)
        val items = checkNotNull(resolver.query(Data.CONTENT_URI, columns,
            Data.RAW_CONTACT_ID + " = ? AND " + Data.MIMETYPE + " IN (?,?,?)", arrayOf(rawId, *kinds), Data._ID + " ASC"))
        return items.use { c ->
            check(c.count <= 100)
            buildList {
                while (c.moveToNext()) add(ContactItem(c.getLong(0), c.getString(1), c.getString(2).orEmpty(),
                    c.getString(3), c.getString(4)))
            }
        }
    }

    private fun contactReview(): String {
        require(ref.none { it in "/?#" })
        val lookup = Uri.withAppendedPath(Contacts.CONTENT_LOOKUP_URI, ref)
        val contact = row(lookup, listOf(Contacts._ID, Contacts.LOOKUP_KEY, Contacts.DISPLAY_NAME))
        if (contact[Contacts.LOOKUP_KEY] != ref) changed()
        val id = contact.getValue(Contacts._ID)!!
        val where = RawContacts.CONTACT_ID + " = ? AND " + RawContacts.DELETED + " = 0"
        val raw = row(RawContacts.CONTENT_URI, listOf(RawContacts._ID, RawContacts.ACCOUNT_NAME, RawContacts.ACCOUNT_TYPE,
            RawContacts.VERSION), where, arrayOf(id))
        // Android's contacts provider accepts these flags in selections but not as projected columns.
        val writable = where + " AND " + RawContacts.RAW_CONTACT_IS_READ_ONLY + " = 0"
        row(RawContacts.CONTENT_URI, listOf(RawContacts._ID), writable, arrayOf(id))
        val rawId = raw.getValue(RawContacts._ID)!!
        val rows = contactItems(rawId)
        val phone = field("addPhoneNumber", 33)?.also { require(Regex("""\+?[0-9][0-9 ()-]{0,31}""").matches(it)) }
        val email = field("addEmailAddress", 320)?.also { require(android.util.Patterns.EMAIL_ADDRESS.matcher(it).matches()) }
        val company = field("organization", 200)
        val organizations = rows.filter { it.kind == Organization.CONTENT_ITEM_TYPE }
        if (company != null) check(organizations.size <= 1)
        val old = organizations.singleOrNull()
        val changes = mutableListOf<Field>()
        val original = mutableListOf(Field("账号", raw[RawContacts.ACCOUNT_NAME].orEmpty().ifBlank { "本机" }))
        val operations = arrayListOf(
            assertSame(lookup, contact),
            ContentProviderOperation.newAssertQuery(RawContacts.CONTENT_URI).withSelection(where, arrayOf(id)).withExpectedCount(1).build(),
            ContentProviderOperation.newAssertQuery(RawContacts.CONTENT_URI).withSelection(writable, arrayOf(id))
                .apply { raw.forEach { (key, value) -> withValue(key, value) } }.withExpectedCount(1).build()
        )
        fun insert(kind: String, value: String, type: Int) = ContentProviderOperation.newInsert(Data.CONTENT_URI)
            .withValue(Data.RAW_CONTACT_ID, rawId.toLong()).withValue(Data.MIMETYPE, kind)
            .withValue(Data.DATA1, value).withValue(Data.DATA2, type).build()
        val phones = rows.filter { it.kind == Phone.CONTENT_ITEM_TYPE }
        val emails = rows.filter { it.kind == Email.CONTENT_ITEM_TYPE }
        if (phones.isNotEmpty()) original += Field("原号码", phones.joinToString("\n") { it.value })
        if (emails.isNotEmpty()) original += Field("原邮箱", emails.joinToString("\n") { it.value })
        if (delete) {
            // Aggregate contact deletion can remove records from several accounts. Only the one
            // writable raw row reviewed above is a valid target, with all checks in the same batch.
            val rawUri = ContentUris.withAppendedId(RawContacts.CONTENT_URI, rawId.toLong())
            operations += ContentProviderOperation.newDelete(rawUri)
                .withSelection(writable, arrayOf(id)).withExpectedCount(1).build()
            applyReviewed = {
                beforeWrite()
                resolver.applyBatch(ContactsContract.AUTHORITY, operations)
                checkNotNull(resolver.query(rawUri, arrayOf(RawContacts._ID), RawContacts.DELETED + " = 0", null, null))
                    .use { check(it.count == 0) }
                ""
            }
            review = Review(contact[Contacts.DISPLAY_NAME].orEmpty().ifBlank { "未命名联系人" }, original)
            return "仅删除这一位联系人。同步账号中的更改可能影响其他设备。"
        }
        if (company != null && old?.value.orEmpty() != company) {
            original += Field("原单位", old?.value.orEmpty().ifBlank { "无" })
            changes += Field("新单位", company.ifEmpty { "清空" }, true)
            if (old != null) row(Data.CONTENT_URI, listOf(Data._ID),
                Data._ID + " = ? AND " + Data.IS_READ_ONLY + " = 0", arrayOf(old.id.toString()))
            operations += if (old == null) insert(Organization.CONTENT_ITEM_TYPE, company, Organization.TYPE_WORK)
                else ContentProviderOperation.newUpdate(ContentUris.withAppendedId(Data.CONTENT_URI, old.id))
                    .withSelection(Data.IS_READ_ONLY + " = 0", null).withValue(Organization.COMPANY, company).withExpectedCount(1).build()
        }
        if (phone != null) {
            require(phones.none { PhoneNumberUtils.normalizeNumber(it.value) == PhoneNumberUtils.normalizeNumber(phone) })
            changes += Field("新增号码", phone, true)
            operations += insert(Phone.CONTENT_ITEM_TYPE, phone, Phone.TYPE_MOBILE)
        }
        if (email != null) {
            require(emails.none { it.value.trim().equals(email, true) })
            changes += Field("新增邮箱", email, true)
            operations += insert(Email.CONTENT_ITEM_TYPE, email, Email.TYPE_OTHER)
        }
        require(changes.isNotEmpty())
        applyReviewed = {
            beforeWrite()
            resolver.applyBatch(ContactsContract.AUTHORITY, operations)
            val after = contactItems(rawId)
            for (item in rows) {
                val expected = if (item == old && company != null) item.copy(value = company) else item
                check(expected in after)
            }
            if (phone != null) check(after.count { it.kind == Phone.CONTENT_ITEM_TYPE && it.value == phone } == 1)
            if (email != null) check(after.count { it.kind == Email.CONTENT_ITEM_TYPE && it.value == email } == 1)
            if (company != null && company.isNotEmpty()) check(after.single { it.kind == Organization.CONTENT_ITEM_TYPE }.value == company)
            KeecoContacts.reference(context, ContentUris.withAppendedId(RawContacts.CONTENT_URI, rawId.toLong()))
        }
        review = Review(contact[Contacts.DISPLAY_NAME].orEmpty().ifBlank { "未命名联系人" }, original + changes)
        return "仅修改这一位联系人，已有的号码和邮箱会保留。"
    }
}
