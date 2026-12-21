package ac.cn.tlaic.keeco

import android.provider.CalendarContract.Events
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** A whole-row delete is safe only for a proven standalone event. */
internal object KeecoEventDeletion {
    enum class Action { SINGLE, CANCEL_INSTANCE, EXCLUDE_DATE }

    fun plan(event: Map<String, String?>, begin: Long, end: Long): Action? {
        if (!event.keys.containsAll(listOf(Events.RRULE, Events.RDATE, Events.EXRULE, Events.EXDATE,
                Events.ORIGINAL_ID, Events.ORIGINAL_SYNC_ID, Events.ORIGINAL_INSTANCE_TIME))) return null
        if (end <= begin || event[Events.DTSTART]?.toLongOrNull() == null) return null
        if (listOf(Events.ORIGINAL_ID, Events.ORIGINAL_SYNC_ID, Events.ORIGINAL_INSTANCE_TIME)
                .any { !event[it].isNullOrEmpty() }) return null
        if (!event[Events.RRULE].isNullOrEmpty() || !event[Events.RDATE].isNullOrEmpty()) {
            if (!event[Events._SYNC_ID].isNullOrEmpty()) return Action.CANCEL_INSTANCE
            // Do not mix a new UTC EXDATE into a provider-specific or local-time list.
            val exclusions = event[Events.EXDATE]
            if (begin % 1000 != 0L || event[Events.DURATION].isNullOrBlank() ||
                !exclusions.isNullOrEmpty() && exclusions.split(',').any { !utc.matches(it) }) return null
            return Action.EXCLUDE_DATE
        }
        if (!event[Events.EXRULE].isNullOrEmpty() || !event[Events.EXDATE].isNullOrEmpty() ||
            event[Events.DTSTART]?.toLongOrNull() != begin || event[Events.DTEND]?.toLongOrNull() != end) return null
        return Action.SINGLE
    }

    private val utc = Regex("[0-9]{8}T[0-9]{6}Z")
    fun exclude(previous: String?, begin: Long): String {
        val day = SimpleDateFormat("yyyyMMdd'T'HHmmss'Z'", Locale.US)
            .apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date(begin))
        return if (previous.isNullOrEmpty()) day else "$previous,$day"
    }
}
