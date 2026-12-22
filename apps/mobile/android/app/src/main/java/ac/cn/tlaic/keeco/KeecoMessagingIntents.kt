package ac.cn.tlaic.keeco

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.IBinder
import android.provider.Telephony
import android.telephony.SubscriptionManager

internal data class KeecoMessageDraft(val to: String, val body: String) {
    fun prefill(intent: Intent) {
        intent.action = Intent.ACTION_SENDTO
        intent.data = Uri.fromParts("smsto", to, null)
        intent.putExtra("sms_body", body)
    }

    fun numbers(): List<String>? {
        val numbers = to.split(';', ',', '；', '，').map {
            it.trim().replace(Regex("[ ()-]"), "")
        }
        return numbers.takeIf { list -> list.size in 1..10 &&
            list.all { Regex("\\+?[0-9]{1,32}").matches(it) } &&
            list.distinct().size == list.size }
    }

    companion object {
        const val RESPOND = "android.intent.action.RESPOND_VIA_MESSAGE"
        const val MAX_TEXT = 8000
        const val MAX_TO = 350

        fun from(intent: Intent): KeecoMessageDraft? = runCatching {
            if (intent.action != Intent.ACTION_SENDTO && intent.action != RESPOND) return null
            val uri = intent.data ?: return null
            if (uri.scheme !in setOf("sms", "smsto", "mms", "mmsto") || uri.fragment != null) return null
            val raw = uri.encodedSchemeSpecificPart ?: return null
            if (raw.length > 100000) return null
            val to = Uri.decode(raw.substringBefore('?'))
            val text = intent.getStringExtra("sms_body") ?: intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                ?: raw.substringAfter('?', "").split('&').firstOrNull { it.startsWith("body=") }
                    ?.let { Uri.decode(it.substringAfter('=')) }.orEmpty()
            if (to.length > MAX_TO || text.length > MAX_TEXT) return null
            KeecoMessageDraft(to, text)
        }.getOrNull()
    }
}

class KeecoMessagingRespondService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val draft = intent?.takeIf { it.action == KeecoMessageDraft.RESPOND }?.let(KeecoMessageDraft::from)
        if (draft == null || draft.numbers()?.size != 1 || !KeecoMessaging.canRead(this)) {
            stopSelfResult(startId)
            return START_NOT_STICKY
        }
        // Telecom may invoke this while locked. Keep a recoverable system draft, never
        // launch a background activity or turn an incoming intent into a send.
        KeecoMessaging.worker.execute {
            try {
                runCatching { KeecoMessagingStore.saveReply(this, draft) }
                KeecoMessaging.notify(this, "有一条回复待确认", draft)
            } finally { stopSelfResult(startId) }
        }
        return START_NOT_STICKY
    }
}

internal fun Intent.messageSubscription(): Int {
    val value = extras?.get("subscription") as? Number
    return value?.toInt() ?: if (android.os.Build.VERSION.SDK_INT >= 26)
        getIntExtra(SubscriptionManager.EXTRA_SUBSCRIPTION_INDEX, SubscriptionManager.INVALID_SUBSCRIPTION_ID)
    else SubscriptionManager.INVALID_SUBSCRIPTION_ID
}

class KeecoMessagingSmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_DELIVER_ACTION) return
        KeecoMessaging.receive(this, context) {
            val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent)
            val first = parts.firstOrNull() ?: return@receive
            val sender = first.originatingAddress.orEmpty()
            if (parts.any { it.originatingAddress.orEmpty() != sender }) return@receive
            val body = parts.joinToString("") { it.messageBody.orEmpty() }
            val added = KeecoMessagingStore.incoming(context, sender, body, first.timestampMillis,
                intent.messageSubscription(), first.serviceCenterAddress)
            if (added) KeecoMessaging.notify(context, "收到新短信")
        }
    }
}

class KeecoMessagingResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val code = resultCode
        KeecoMessaging.receive(this, context) {
            if (intent.action == KeecoMessagingMms.RESULT) KeecoMessagingMms.complete(context, intent, code)
            else KeecoMessagingSms.result(context, intent, code)
        }
    }
}
