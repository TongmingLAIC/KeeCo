package ac.cn.tlaic.keeco

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.Person

/** The system Telecom ringer owns DND, volume and the screening service's silent-call requests. */
internal object KeecoCallAlerts {
    private const val INCOMING = "keeco.telecom.incoming"
    private const val ONGOING = "keeco.telecom.ongoing"
    private const val ID = 0x7401
    private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    fun notificationsEnabled(app: Context): Boolean {
        val manager = app.getSystemService(NotificationManager::class.java)
        return manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 26 ||
            listOf(INCOMING, ONGOING).none { manager.getNotificationChannel(it)?.importance == NotificationManager.IMPORTANCE_NONE })
    }

    fun fullScreenAllowed(app: Context) =
        Build.VERSION.SDK_INT < 34 || app.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

    fun screen(app: Context, token: String, action: String = "show") =
        Intent(app, KeecoActiveCallActivity::class.java).setAction(action)
            .setData(Uri.fromParts("keeco-call", token, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    private fun pending(app: Context, token: String, action: String) =
        if (action == "end" || action == "reject")
            PendingIntent.getBroadcast(app, 0, Intent(app, KeecoCallActionReceiver::class.java)
                .setData(Uri.fromParts("keeco-call", token, null)).setAction(action), FLAGS)
        else PendingIntent.getActivity(app, 0, screen(app, token, action), FLAGS)

    fun show(app: Context, row: KeecoPhoneCall): Boolean = runCatching {
        val manager = app.getSystemService(NotificationManager::class.java)
        val incoming = row.ringing
        val channel = if (incoming) INCOMING else ONGOING
        val title = if (incoming) "来电" else row.status
        if (Build.VERSION.SDK_INT >= 26) {
            val importance = if (incoming) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_LOW
            manager.createNotificationChannel(NotificationChannel(channel, if (incoming) "来电" else "通话", importance).apply {
                setSound(null, null)
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            })
        }
        if (!notificationsEnabled(app)) return false
        val open = pending(app, row.token, "show")
        val caller = Person.Builder().setName(title).setImportant(true).build()
        val style = if (incoming) NotificationCompat.CallStyle.forIncomingCall(
            caller, pending(app, row.token, "reject"), pending(app, row.token, "answer"))
            else NotificationCompat.CallStyle.forOngoingCall(caller, pending(app, row.token, "end"))
        // Neither notifications nor their extras carry the caller's number, even on an unlocked screen.
        val alert = NotificationCompat.Builder(app, channel).setCategory(Notification.CATEGORY_CALL)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call).setContentTitle(title)
            .setPriority(if (incoming) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC).setOnlyAlertOnce(true)
            .setContentIntent(open).setStyle(style).setOngoing(true)
        if (incoming && fullScreenAllowed(app)) alert.setFullScreenIntent(open, true)
        manager.notify(row.token, ID, alert.build())
        true
    }.getOrDefault(false)

    fun clear(app: Context, token: String) {
        app.getSystemService(NotificationManager::class.java).cancel(token, ID)
    }
}

class KeecoCallActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action !in setOf("end", "reject")) return
        val token = intent.data?.schemeSpecificPart ?: return
        KeecoInCallService.current()?.control(token, intent.action ?: return)
    }
}
