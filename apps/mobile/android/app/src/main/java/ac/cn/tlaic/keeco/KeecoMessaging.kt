package ac.cn.tlaic.keeco

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.role.RoleManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import java.util.concurrent.Executors

internal object KeecoMessaging {
    private const val CHANNEL = "keeco.mobile.messages"
    private const val NEW = 4901
    private const val REPLY = 4902
    val worker = Executors.newSingleThreadExecutor()

    fun roleHeld(context: Context) = Build.VERSION.SDK_INT >= 29 && runCatching {
        context.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_SMS)
    }.getOrDefault(false)

    fun canRead(context: Context) = roleHeld(context) &&
        context.checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED

    fun notificationsEnabled(context: Context) = runCatching {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 26 ||
            manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE)
    }.getOrDefault(false)

    fun notify(context: Context, title: String, draft: KeecoMessageDraft? = null) {
        if (!roleHeld(context)) return
        val manager = context.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26)
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "短信和彩信", NotificationManager.IMPORTANCE_HIGH))
        if (!notificationsEnabled(context)) return
        val id = if (draft == null) NEW else REPLY
        val open = Intent(context, KeecoMessagingActivity::class.java)
        if (draft != null) draft.prefill(open)
        val tap = PendingIntent.getActivity(context, id, open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        // Lock-screen and notification-listener surfaces never receive the sender or message.
        val notice = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.keeco_message).setContentTitle(title)
            .setContentText(if (draft == null) "打开本机信息查看" else "打开后核对收件人和内容，确认后发送")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(tap).setAutoCancel(true).build()
        runCatching { manager.notify(id, notice) }
    }

    fun receive(receiver: BroadcastReceiver, context: Context, work: () -> Unit) {
        val pending = receiver.goAsync()
        worker.execute {
            try {
                if (roleHeld(context)) work()
            } catch (_: Exception) {
                notify(context, "信息处理未完成，请检查默认应用和存储空间")
            } finally { pending.finish() }
        }
    }
}
