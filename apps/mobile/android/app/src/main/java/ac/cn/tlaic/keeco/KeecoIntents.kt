package ac.cn.tlaic.keeco

import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.AlarmClock
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

internal object KeecoIntents {
    fun coordinates(input: JSONObject): String {
        val lat = input.getDouble("latitude")
        val lon = input.getDouble("longitude")
        require(lat in -90.0..90.0 && lon in -180.0..180.0 && input.getString("mode") in listOf("drive", "walk"))
        return "$lat,$lon"
    }

    fun map(query: String) = Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=" + Uri.encode(query)))
    fun note(title: String, body: String) = Intent("com.google.android.gms.actions.CREATE_NOTE")
        .setType("text/plain")
        // Google NoteIntents uses distinct keys from the framework's text and subject extras.
        .putExtra("com.google.android.gms.actions.extra.NAME", title)
        .putExtra("com.google.android.gms.actions.extra.TEXT", body)
        .putExtra(Intent.EXTRA_TITLE, title).putExtra(Intent.EXTRA_SUBJECT, title).putExtra(Intent.EXTRA_TEXT, body)
    fun note(pm: PackageManager, title: String, body: String): Intent? {
        val draft = note(title, body)
        if (draft.resolveActivity(pm) != null) return draft
        val untyped = Intent(draft).setType(null)
        if (untyped.resolveActivity(pm) != null) return untyped
        if (android.os.Build.VERSION.SDK_INT < 34) return null
        // The system notes role may open a blank editor and ignore prefilling extras.
        val system = Intent(untyped).setAction(Intent.ACTION_CREATE_NOTE)
        if (system.resolveActivity(pm) != null) return system
        return system.setType("text/plain").takeIf { it.resolveActivity(pm) != null }
    }

    fun alarm(hour: Int, minute: Int, label: String) = Intent(AlarmClock.ACTION_SET_ALARM)
        .putExtra(AlarmClock.EXTRA_HOUR, hour).putExtra(AlarmClock.EXTRA_MINUTES, minute)
        .putExtra(AlarmClock.EXTRA_MESSAGE, label).putExtra(AlarmClock.EXTRA_SKIP_UI, false)

    fun timer(seconds: Int, label: String) = Intent(AlarmClock.ACTION_SET_TIMER)
        .putExtra(AlarmClock.EXTRA_LENGTH, seconds).putExtra(AlarmClock.EXTRA_MESSAGE, label)
        .putExtra(AlarmClock.EXTRA_SKIP_UI, false)

    fun compose(to: String, subject: String, body: String): Intent {
        require(android.util.Patterns.EMAIL_ADDRESS.matcher(to).matches() && to.length <= 254)
        require(subject.length <= 500 && !subject.contains(Regex("[\r\n]")) && body.length <= 16000)
        val uri = "mailto:" + Uri.encode(to, "@") + "?subject=" + Uri.encode(subject) + "&body=" + Uri.encode(body)
        return Intent(Intent.ACTION_SENDTO, Uri.parse(uri))
            .putExtra(Intent.EXTRA_EMAIL, arrayOf(to)).putExtra(Intent.EXTRA_SUBJECT, subject).putExtra(Intent.EXTRA_TEXT, body)
    }

    fun open(task: KeecoSystemTask) {
        val host = task.host
        val input = task.input
        val intent = when (task.action) {
            "maps.open" -> map(coordinates(input))
            "maps.lookup" -> map(input.getString("query").also { require(it.isNotBlank() && it.length <= 200) })
            "timer.start" -> timer(input.getInt("seconds").also { require(it in 1..86400) },
                input.getString("label").also { require(it.length in 1..100) })
            "clock.alarm" -> alarm(input.getInt("hour").also { require(it in 0..23) },
                input.getInt("minute").also { require(it in 0..59) }, input.getString("label").also { require(it.length in 1..100) })
            "app.open" -> {
                val name = input.getString("packageName")
                require(name != host.packageName && KeecoDeviceData.packageId.matches(name))
                val app = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(name)
                val target = host.packageManager.queryIntentActivities(app, 0).firstOrNull {
                    it.activityInfo?.let { activity -> activity.exported && activity.enabled && activity.packageName == name } == true
                }?.activityInfo ?: return task.fail("handler_unavailable")
                app.setClassName(name, target.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            "note.create" -> note(host.packageManager, input.getString("title").also { require(it.length in 1..200) },
                input.getString("body").also { require(it.length in 1..8000) }) ?: return task.fail("handler_unavailable")
            "mail.compose" -> {
                val draft = compose(input.getString("to"), input.getString("subject"), input.getString("body"))
                if (input.has("attachmentId")) return mailAttachment(task, draft)
                draft
            }
            else -> error("invalid_action")
        }
        host.startActivity(intent)
        task.finish("opened")
    }

    private fun mailAttachment(task: KeecoSystemTask, draft: Intent) {
        val host = task.host
        val pm = host.packageManager
        val handlers = pm.queryIntentActivities(draft, PackageManager.MATCH_DEFAULT_ONLY)
            .map { it.activityInfo.packageName }.filter { it != host.packageName }.toSet()
        val send = Intent(Intent.ACTION_SEND).setType(task.input.getString("mediaType")).putExtras(draft.extras!!)
        val targets = pm.queryIntentActivities(send, PackageManager.MATCH_DEFAULT_ONLY)
            .map { it.activityInfo }.filter { it.exported && it.enabled && it.packageName in handlers }.distinctBy { it.packageName }
        if (targets.isEmpty()) return task.fail("mail_attachment_unavailable")
        val name = task.input.getString("name")
        require(name.isNotBlank() && name !in setOf(".", "..") && File(name).name == name)
        val root = File(host.filesDir, "exports/mail").apply { mkdirs() }
        root.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 3600000 }?.forEach { it.deleteRecursively() }
        val dir = File.createTempFile("draft-", "", root).apply { check(delete() && mkdir()) }
        try {
            val file = File(dir, name)
            file.writeBytes(task.bytes())
            val uri = FileProvider.getUriForFile(host, host.packageName + ".fileprovider", file)
            send.clipData = ClipData.newRawUri(name, uri)
            send.putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            val options = targets.take(3).map { Intent(send).setClassName(it.packageName, it.name) }
            val chooser = Intent.createChooser(options.first(), null)
                .putExtra(Intent.EXTRA_INITIAL_INTENTS, options.drop(1).toTypedArray())
            if (!task.active) { dir.deleteRecursively(); return }
            host.startActivity(chooser)
            val context = host.applicationContext
            // The editor may need to read after the trusted request has finished.
            android.os.Handler(host.mainLooper).postDelayed({
                context.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                dir.deleteRecursively()
            }, 3600000)
            task.finish("opened")
        } catch (failure: Exception) {
            dir.deleteRecursively()
            throw failure
        }
    }
}
