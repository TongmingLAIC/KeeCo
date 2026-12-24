package ac.cn.tlaic.keeco

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentProvider
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.Telephony
import android.provider.Telephony.Mms
import androidx.core.content.edit
import androidx.core.net.toUri
import java.io.File
import java.net.URI
import java.util.UUID

class KeecoMessagingMmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.WAP_PUSH_DELIVER_ACTION ||
            intent.type != "application/vnd.wap.mms-message") return
        val payload = intent.getByteArrayExtra("data") ?: return
        if (payload.size < 2 || payload[1].toInt() and 255 != 130) return
        KeecoMessaging.receive(this, context) {
            if (KeecoMessagingMms.receive(context, payload, intent.messageSubscription()))
                KeecoMessaging.notify(context, "收到彩信通知")
        }
    }
}

internal object KeecoMessagingMms {
    const val RESULT = "ac.cn.tlaic.keeco.MMS_RECEIVED"
    private const val TTL = 10 * 60000L
    private fun store(app: Context) = app.getSharedPreferences("keeco-mms-incoming", Context.MODE_PRIVATE)
    private fun content(app: Context, token: String) =
        "content://${app.packageName}.messaging.mms/$token".toUri()
    private fun archive(app: Context, token: String) = File(app.cacheDir, "mms-$token.pdu")
    private fun usable(url: String) = URI(url).let {
        it.scheme in setOf("http", "https") && it.host != null && it.userInfo == null && it.fragment == null
    }

    fun receive(app: Context, bytes: ByteArray, subscription: Int): Boolean {
        check(KeecoMessaging.roleHeld(app))
        val notice = KeecoMessagingPdu(bytes).notice()
        require(usable(notice.location))
        val resolver = app.contentResolver
        resolver.query(Mms.CONTENT_URI, arrayOf(Mms._ID), "ct_l=? AND tr_id=?",
            arrayOf(notice.location, notice.transaction), null)?.use { if (it.moveToFirst()) return false }
        val thread = Telephony.Threads.getOrCreateThreadId(app, notice.address.ifBlank { "unknown" })
        val uri = checkNotNull(resolver.insert(Mms.Inbox.CONTENT_URI, ContentValues().apply {
            put(Mms.THREAD_ID, thread)
            put(Mms.CONTENT_LOCATION, notice.location)
            put(Mms.TRANSACTION_ID, notice.transaction)
            put(Mms.MESSAGE_TYPE, 130)
            put(Mms.MESSAGE_SIZE, notice.size)
            put(Mms.DATE, System.currentTimeMillis() / 1000L)
            put(Mms.SUBSCRIPTION_ID, subscription)
            put(Mms.READ, 0)
            put(Mms.SEEN, 0)
        }))
        val id = ContentUris.parseId(uri)
        if (notice.address.isNotBlank()) resolver.insert("content://mms/$id/addr".toUri(), ContentValues().apply {
            put("address", notice.address)
            put("type", 137)
            put("charset", 106)
        })
        return true
    }

    @Suppress("DEPRECATION")
    fun download(app: Context, id: Long) {
        check(KeecoMessaging.canRead(app))
        val prefs = store(app)
        val now = System.currentTimeMillis()
        for ((key, value) in prefs.all) {
            val info = (value as? String)?.split(":") ?: continue
            if (now - info[1].toLong() >= TTL) {
                prefs.edit { remove(key) }
                archive(app, key).delete()
            } else check(info.first() != id.toString())
        }
        val uri = ContentUris.withAppendedId(Mms.CONTENT_URI, id)
        val fields = arrayOf(Mms.CONTENT_LOCATION, Mms.SUBSCRIPTION_ID, Mms.MESSAGE_SIZE)
        checkNotNull(app.contentResolver.query(uri, fields, "m_type=130 AND creator=?", arrayOf(app.packageName), null)).use {
            check(it.moveToFirst())
            val location = it.getString(0)
            require(usable(location) && it.getLong(2) <= KeecoMessagingPdu.MAX_SIZE)
            val manager = KeecoMessagingSms.manager(app, it.getInt(1))
            val token = UUID.randomUUID().toString()
            val target = content(app, token)
            val result = Intent(app, KeecoMessagingResultReceiver::class.java).setAction(RESULT).setData(target)
            val callback = PendingIntent.getBroadcast(app, 0, result, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT)
            check(prefs.edit().putString(token, "$id:$now").commit())
            try {
                check(KeecoMessaging.roleHeld(app))
                // Carrier traffic belongs to the platform MMS stack. Never fetch this URL with an app HTTP client.
                manager.downloadMultimediaMessage(app, location, target, null, callback)
            } catch (failure: Exception) {
                prefs.edit { remove(token) }
                archive(app, token).delete()
                throw failure
            }
        }
    }

    fun authorize(app: Context, uri: Uri): Pair<File, Long> {
        val token = UUID.fromString(uri.lastPathSegment).toString()
        check(content(app, token) == uri && KeecoMessaging.roleHeld(app))
        val info = checkNotNull(store(app).getString(token, null)).split(":")
        require(System.currentTimeMillis() - info[1].toLong() in 0L until TTL)
        return archive(app, token) to info.first().toLong()
    }

    fun complete(app: Context, intent: Intent, result: Int) {
        val target = checkNotNull(intent.data)
        val (file, id) = authorize(app, target)
        val ok = try {
            result == Activity.RESULT_OK && file.length() in 1L..KeecoMessagingPdu.MAX_SIZE.toLong() &&
                runCatching { persist(app, id, file.readBytes()) }.isSuccess
        } finally {
            app.revokeUriPermission(target, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            file.delete()
            store(app).edit { remove(target.lastPathSegment) }
        }
        KeecoMessaging.notify(app, if (ok) "已收到彩信" else "未能接收彩信，请在会话中重试")
    }

    fun persist(app: Context, id: Long, bytes: ByteArray) {
        check(KeecoMessaging.canRead(app))
        val resolver = app.contentResolver
        val uri = ContentUris.withAppendedId(Mms.CONTENT_URI, id)
        val transaction = checkNotNull(resolver.query(uri, arrayOf(Mms.TRANSACTION_ID),
            "m_type=130 AND creator=?", arrayOf(app.packageName), null)).use {
            check(it.moveToFirst())
            it.getString(0)
        }
        val parts = KeecoMessagingPdu(bytes).retrieve(transaction)
        val written = mutableListOf<Uri>()
        try {
            parts.forEachIndexed { seq, part ->
                val text = part.type == "text/plain"
                val mime = if (text || part.type in setOf("image/png", "image/jpeg", "image/gif", "image/webp",
                    "video/mp4", "audio/amr", "audio/mpeg", "application/smil")) part.type else "application/octet-stream"
                val partUri = checkNotNull(resolver.insert("content://mms/$id/part".toUri(), ContentValues().apply {
                    put("ct", mime)
                    put("seq", seq)
                    if (text || mime == "application/smil") {
                        require(part.data.size <= 256 * 1024)
                        put("chset", 106)
                        put("text", String(part.data, part.charset))
                    }
                }))
                written.add(partUri)
                if (!text && mime != "application/smil") checkNotNull(resolver.openOutputStream(partUri)).use { it.write(part.data) }
            }
            check(KeecoMessaging.roleHeld(app))
            check(resolver.update(uri, ContentValues().apply {
                put(Mms.MESSAGE_TYPE, 132)
                put(Mms.MESSAGE_SIZE, bytes.size)
                put(Mms.READ, 0)
                put(Mms.SEEN, 0)
            }, "m_type=130 AND tr_id=?", arrayOf(transaction)) == 1)
        } catch (error: Exception) {
            written.forEach { runCatching { resolver.delete(it, null, null) } }
            throw error
        }
    }
}

class KeecoMessagingMmsProvider : ContentProvider() {
    override fun onCreate() = true
    override fun getType(uri: Uri) = "application/vnd.wap.mms-message"
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?) = null
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        require(mode in setOf("w", "wt", "rw", "rwt"))
        val file = KeecoMessagingMms.authorize(checkNotNull(context), uri).first
        check(file.createNewFile())
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_WRITE_ONLY)
    }
}
