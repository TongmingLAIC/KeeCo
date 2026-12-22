package ac.cn.tlaic.keeco

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import androidx.core.net.toUri
import android.provider.Telephony
import android.provider.Telephony.Mms
import android.provider.Telephony.Sms

internal data class KeecoMessage(
    val id: Long,
    val thread: Long,
    val address: String,
    val body: String,
    val whenMs: Long,
    val incoming: Boolean,
    val unread: Boolean,
    val label: String,
    val media: Boolean = false,
    val download: Boolean = false,
    val draft: Boolean = false,
    val images: List<Long> = emptyList()
)

internal object KeecoMessagingStore {
    fun incoming(context: Context, sender: String, body: String, sent: Long, subscription: Int, center: String?): Boolean {
        check(KeecoMessaging.roleHeld(context))
        val resolver = context.contentResolver
        if (sent > 0 && KeecoMessaging.canRead(context)) {
            // A delivery may be replayed by the system after a process restart.
            val duplicate = resolver.query(Sms.Inbox.CONTENT_URI, arrayOf(Sms.BODY),
                "address=? AND date_sent=? AND sub_id=?", arrayOf(sender, sent.toString(), subscription.toString()),
                null)?.use { rows ->
                while (rows.moveToNext()) if (rows.getString(0) == body) return@use true
                false
            } ?: false
            if (duplicate) return false
        }
        val values = ContentValues().apply {
            put(Sms.ADDRESS, sender)
            put(Sms.BODY, body)
            put(Sms.DATE_SENT, sent)
            put(Sms.DATE, System.currentTimeMillis())
            put(Sms.SUBSCRIPTION_ID, subscription)
            put(Sms.SERVICE_CENTER, center)
            put(Sms.READ, 0)
            put(Sms.SEEN, 0)
        }
        check(KeecoMessaging.roleHeld(context))
        return checkNotNull(resolver.insert(Sms.Inbox.CONTENT_URI, values)).lastPathSegment != null
    }

    fun saveReply(context: Context, draft: KeecoMessageDraft) {
        check(KeecoMessaging.canRead(context))
        val number = draft.numbers()?.singleOrNull() ?: return
        val thread = Telephony.Threads.getOrCreateThreadId(context, number)
        val resolver = context.contentResolver
        // Inserting a second draft through Telephony can erase the first draft.
        resolver.query(Sms.Draft.CONTENT_URI, arrayOf(Sms._ID), "thread_id=?",
            arrayOf(thread.toString()), null)?.use { if (it.moveToFirst()) return } ?: return
        if (KeecoMessaging.roleHeld(context)) resolver.insert(Sms.Draft.CONTENT_URI, ContentValues().apply {
            put(Sms.ADDRESS, number)
            put(Sms.THREAD_ID, thread)
            put(Sms.BODY, draft.body)
            put(Sms.DATE, System.currentTimeMillis())
            put(Sms.READ, 1)
        })
    }

    fun history(context: Context, thread: Long?, limit: Int): List<KeecoMessage> {
        check(KeecoMessaging.canRead(context))
        val resolver = context.contentResolver
        val messages = mutableListOf<KeecoMessage>()
        val where = if (thread != null) "thread_id=?" else null
        val args = thread?.let { arrayOf(it.toString()) }
        val seen = mutableSetOf<Long>()
        val sort = "date DESC, _id DESC"
        val columns = arrayOf(Sms._ID, Sms.THREAD_ID, Sms.ADDRESS, Sms.BODY, Sms.DATE, Sms.TYPE, Sms.READ, Sms.STATUS)
        checkNotNull(resolver.query(Sms.CONTENT_URI, columns, where, args, sort)).use { row ->
            while (row.moveToNext()) {
                val key = row.getLong(1)
                if (thread == null && !seen.add(key)) continue
                val type = row.getInt(5)
                val incoming = type == Sms.MESSAGE_TYPE_INBOX
                val status = if (row.isNull(7)) Sms.STATUS_NONE else row.getInt(7)
                val state = when (type) {
                    Sms.MESSAGE_TYPE_INBOX -> "已接收"
                    Sms.MESSAGE_TYPE_DRAFT -> "草稿"
                    Sms.MESSAGE_TYPE_OUTBOX, Sms.MESSAGE_TYPE_QUEUED ->
                        if (System.currentTimeMillis() - row.getLong(4) > 300000) "发送结果未知" else "发送中"
                    Sms.MESSAGE_TYPE_FAILED -> "发送失败"
                    Sms.MESSAGE_TYPE_SENT -> when {
                        status == Sms.STATUS_COMPLETE -> "已送达"
                        status >= Sms.STATUS_FAILED -> "未送达"
                        else -> "已发送"
                    }
                    else -> "状态未知"
                }
                messages.add(KeecoMessage(row.getLong(0), key, row.getString(2).orEmpty(), row.getString(3).orEmpty(),
                    row.getLong(4), incoming, incoming && row.getInt(6) == 0, state, draft = type == Sms.MESSAGE_TYPE_DRAFT))
                if (messages.size >= limit) break
            }
        }
        seen.clear()
        val mediaColumns = arrayOf(Mms._ID, Mms.THREAD_ID, Mms.DATE, Mms.MESSAGE_BOX, Mms.READ, Mms.MESSAGE_TYPE, Mms.SUBJECT)
        checkNotNull(resolver.query(Mms.CONTENT_URI, mediaColumns, where, args, sort)).use { row ->
            val start = messages.size
            while (row.moveToNext()) {
                val id = row.getLong(0)
                val key = row.getLong(1)
                if (thread == null && !seen.add(key)) continue
                val received = row.getInt(3) == Mms.MESSAGE_BOX_INBOX
                val number = resolver.query("content://mms/$id/addr".toUri(), arrayOf("address"),
                    "type=?", arrayOf(if (received) "137" else "151"), null)
                    ?.use { if (it.moveToFirst()) it.getString(0) else null }.orEmpty()
                val notification = received && row.getInt(5) == 130
                val label = when {
                    notification -> "待接收彩信"
                    received -> "已接收彩信"
                    row.getInt(3) == Mms.MESSAGE_BOX_SENT -> "彩信已发送"
                    else -> "彩信"
                }
                val images = mutableListOf<Long>()
                val content = if (notification) "" else mediaText(context, id, images)
                messages.add(KeecoMessage(id, key, number, content.ifBlank { row.getString(6).orEmpty().ifBlank { label } },
                    row.getLong(2) * 1000L, received, received && row.getInt(4) == 0, label, media = true,
                    download = notification, images = images))
                if (messages.size - start >= limit) break
            }
        }
        check(KeecoMessaging.canRead(context))
        val recent = messages.sortedByDescending { it.whenMs }
        return (if (thread == null) recent.distinctBy { it.thread } else recent).take(limit)
    }

    private fun mediaText(context: Context, id: Long, images: MutableList<Long>): String {
        return context.contentResolver.query("content://mms/$id/part".toUri(), arrayOf("ct", "text", "_id"),
            null, null, "seq ASC")?.use { parts ->
            val summary = StringBuilder()
            var attachments = 0
            while (parts.moveToNext() && summary.length < 16000) {
                when (parts.getString(0)) {
                    "text/plain" -> summary.appendLine(parts.getString(1).orEmpty().take(16000))
                    "application/smil" -> Unit
                    else -> {
                        if (parts.getString(0) in KeecoMessagingImages.types) images.add(parts.getLong(2))
                        attachments++
                    }
                }
            }
            if (attachments > 0) summary.append("彩信附件 · $attachments 项")
            summary.toString().trim()
        }.orEmpty()
    }

    fun markRead(context: Context, list: List<KeecoMessage>) {
        for ((media, rows) in list.filter { it.unread }.groupBy { it.media }) {
            check(KeecoMessaging.canRead(context))
            val uri = if (media) Mms.CONTENT_URI else Sms.CONTENT_URI
            val values = ContentValues().apply { put("read", 1); put("seen", 1) }
            for (group in rows.chunked(100)) {
                val ids = group.joinToString(",") { it.id.toString() }
                context.contentResolver.update(uri, values, "_id IN ($ids) AND read=0", null)
            }
        }
    }

    fun discardSentDraft(context: Context, draft: KeecoMessage) {
        if (!draft.draft || !KeecoMessaging.canRead(context)) return
        context.contentResolver.delete(ContentUris.withAppendedId(Sms.CONTENT_URI, draft.id),
            "type=? AND date=? AND creator=?",
            arrayOf(Sms.MESSAGE_TYPE_DRAFT.toString(), draft.whenMs.toString(), context.packageName))
    }
}
