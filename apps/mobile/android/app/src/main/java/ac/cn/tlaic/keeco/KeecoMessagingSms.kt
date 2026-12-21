package ac.cn.tlaic.keeco

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.net.toUri
import android.os.Build
import android.provider.Telephony.Sms
import android.telephony.SmsManager
import android.telephony.SmsMessage
import android.telephony.SubscriptionManager
import androidx.core.content.edit
import org.json.JSONObject
import java.util.UUID

internal object KeecoMessagingSms {
    data class Plan(val numbers: List<String>, val parts: List<String>, val subscription: Int)
    private const val SENT = "ac.cn.tlaic.keeco.SMS_SENT"
    private const val REPORT = "ac.cn.tlaic.keeco.SMS_DELIVERY"
    private const val WINDOW = 7 * 24 * 3600000L

    @Suppress("DEPRECATION")
    fun manager(context: Context, subscription: Int): SmsManager {
        check(Build.VERSION.SDK_INT >= 29 && SubscriptionManager.isValidSubscriptionId(subscription))
        return if (Build.VERSION.SDK_INT >= 31) context.getSystemService(SmsManager::class.java)
            .createForSubscriptionId(subscription) else SmsManager.getSmsManagerForSubscriptionId(subscription)
    }

    fun plan(context: Context, draft: KeecoMessageDraft): Plan {
        check(KeecoMessaging.canRead(context) && draft.body.isNotBlank() && draft.body.length <= KeecoMessageDraft.MAX_TEXT)
        check(context.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED)
        val sub = SubscriptionManager.getDefaultSmsSubscriptionId()
        val parts = manager(context, sub).divideMessage(draft.body)
        require(parts.size in 1..255 && parts.joinToString("") == draft.body)
        return Plan(checkNotNull(draft.numbers()), parts, sub)
    }

    private fun pending(context: Context) = context.getSharedPreferences("keeco-message-receipts", Context.MODE_PRIVATE)

    private fun callback(context: Context, key: String, part: Int, delivered: Boolean): PendingIntent {
        val intent = Intent(context, KeecoMessagingResultReceiver::class.java)
            .setAction(if (delivered) REPORT else SENT)
            .setData("keeco-sms://receipt/$key/$part".toUri())
        val flags = when {
            !delivered -> PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT
            Build.VERSION.SDK_INT >= 31 -> PendingIntent.FLAG_MUTABLE
            else -> 0
        }
        return PendingIntent.getBroadcast(context, 0, intent, flags)
    }

    fun submit(context: Context, plan: Plan): Int {
        val manager = manager(context, plan.subscription)
        val prefs = pending(context)
        val now = System.currentTimeMillis()
        prefs.edit {
            for ((key, data) in prefs.all) {
                val created = runCatching { JSONObject(data as String).getLong("date") }.getOrDefault(0)
                if (now - created > WINDOW) remove(key)
            }
        }
        return plan.numbers.count { number ->
            runCatching {
                checkAvailable(context, plan.subscription)
                val values = ContentValues().apply {
                    put(Sms.TYPE, Sms.MESSAGE_TYPE_OUTBOX)
                    put(Sms.ADDRESS, number)
                    put(Sms.BODY, plan.parts.joinToString(""))
                    put(Sms.DATE, now)
                    put(Sms.SUBSCRIPTION_ID, plan.subscription)
                    put(Sms.READ, 1)
                    put(Sms.SEEN, 1)
                    put(Sms.STATUS, Sms.STATUS_PENDING)
                }
                val uri = checkNotNull(context.contentResolver.insert(Sms.CONTENT_URI, values))
                val key = UUID.randomUUID().toString()
                try {
                    val parts = plan.parts.indices
                    val sent = parts.mapTo(ArrayList()) { callback(context, key, it, false) }
                    val reports = parts.mapTo(ArrayList()) { callback(context, key, it, true) }
                    // Only the system provider holds message text and recipients. The random
                    // callback token and per-part state survive a cold process restart.
                    val flags = "0".repeat(plan.parts.size)
                    val row = JSONObject().put("id", ContentUris.parseId(uri)).put("date", now)
                        .put("sent", flags).put("delivery", flags)
                    check(prefs.edit().putString(key, row.toString()).commit())
                    checkAvailable(context, plan.subscription)
                    if (parts.count() == 1)
                        manager.sendTextMessage(number, null, plan.parts.single(), sent.single(), reports.single())
                    else manager.sendMultipartTextMessage(number, null, ArrayList(plan.parts), sent, reports)
                } catch (failure: Exception) {
                    prefs.edit { remove(key) }
                    if (KeecoMessaging.roleHeld(context)) context.contentResolver.update(uri,
                        ContentValues().apply { put(Sms.TYPE, Sms.MESSAGE_TYPE_FAILED); put(Sms.STATUS, Sms.STATUS_FAILED) },
                        null, null)
                    throw failure
                }
            }.isSuccess
        }
    }

    private fun checkAvailable(context: Context, subscription: Int) {
        check(KeecoMessaging.canRead(context))
        check(context.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED)
        check(subscription == SubscriptionManager.getDefaultSmsSubscriptionId())
    }

    private fun report(intent: Intent): Char {
        val bytes = intent.getByteArrayExtra("pdu") ?: return '0'
        val format = intent.getStringExtra("format") ?: return '0'
        val message = SmsMessage.createFromPdu(bytes, format) ?: return '0'
        if (!message.isStatusReportMessage) return '0'
        val status = message.status
        return when (format) {
            "3gpp" -> when (status) {
                0 -> '1'
                in 64..127 -> '2'
                else -> '0'
            }
            "3gpp2" -> when {
                status ushr 16 == 2 -> '1'
                status ushr 24 == 3 -> '2'
                else -> '0'
            }
            else -> '0'
        }
    }

    internal fun result(context: Context, intent: Intent, code: Int) {
        val sent = intent.action == SENT
        if (!sent && intent.action != REPORT) return
        val paths = intent.data?.pathSegments ?: return
        if (paths.size != 2) return
        val key = paths.first()
        val part = paths.last().toIntOrNull() ?: return
        val prefs = pending(context)
        val row = JSONObject(prefs.getString(key, null) ?: return)
        if (System.currentTimeMillis() - row.getLong("date") > WINDOW) return
        val value = when {
            sent -> if (code == Activity.RESULT_OK) '1' else '2'
            code == Activity.RESULT_OK -> report(intent)
            else -> '0'
        }
        val field = if (sent) "sent" else "delivery"
        val bits = row.getString(field).toCharArray()
        if (value == '0' || bits.getOrNull(part) != '0') return
        bits[part] = value
        row.put(field, bits.concatToString())
        val (type, status) = state(row.getString("sent"), row.getString("delivery"))
        val uri = ContentUris.withAppendedId(Sms.CONTENT_URI, row.getLong("id"))
        check(KeecoMessaging.roleHeld(context))
        val updated = context.contentResolver.update(uri, ContentValues().apply {
            put(Sms.TYPE, type)
            put(Sms.STATUS, status)
            if (type == Sms.MESSAGE_TYPE_SENT && sent) put(Sms.DATE_SENT, System.currentTimeMillis())
        }, "creator=? AND date=? AND type IN (?,?)", arrayOf(context.packageName, row.getLong("date").toString(),
            Sms.MESSAGE_TYPE_OUTBOX.toString(), Sms.MESSAGE_TYPE_SENT.toString()))
        prefs.edit(commit = true) {
            if (updated == 0 || status != Sms.STATUS_PENDING) remove(key) else putString(key, row.toString())
        }
        if (updated == 1 && type == Sms.MESSAGE_TYPE_FAILED) KeecoMessaging.notify(context, "短信发送失败")
    }

    fun state(sent: String, delivery: String): Pair<Int, Int> = when {
        '2' in sent -> Sms.MESSAGE_TYPE_FAILED to Sms.STATUS_FAILED
        '0' in sent -> Sms.MESSAGE_TYPE_OUTBOX to Sms.STATUS_PENDING
        '2' in delivery -> Sms.MESSAGE_TYPE_SENT to Sms.STATUS_FAILED
        '0' in delivery -> Sms.MESSAGE_TYPE_SENT to Sms.STATUS_PENDING
        else -> Sms.MESSAGE_TYPE_SENT to Sms.STATUS_COMPLETE
    }
}
