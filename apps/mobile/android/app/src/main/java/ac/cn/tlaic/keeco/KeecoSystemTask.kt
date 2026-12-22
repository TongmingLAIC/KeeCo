package ac.cn.tlaic.keeco

import android.Manifest
import android.app.Activity
import android.appwidget.AppWidgetManager
import android.app.StatusBarManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.speech.RecognizerIntent
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.json.JSONObject

/** One confirmed foreground operation. Nothing from the renderer controls an intent or a path. */
internal class KeecoSystemTask(
    val host: MainActivity,
    val action: String,
    val input: JSONObject,
    val account: String,
    private val ticket: String?,
    private val publicationRef: String?,
    val jobRef: String?,
    val jobTicket: Any?,
    private val live: () -> Boolean,
    val bytes: () -> ByteArray,
    private val launch: (Intent, (Int, Intent?) -> Unit) -> Unit,
    private val request: (String, (Boolean) -> Unit) -> Unit,
    private val result: (JSONObject) -> Unit,
    private val attachment: (KeecoDeviceFile) -> Unit
) : DefaultLifecycleObserver {
    companion object {
        val actions = listOf("maps.open", "maps.lookup", "mail.compose", "note.create", "clock.alarm", "timer.start",
            "app.open", "camera.capture", "speech.speak", "speech.recognize", "audio.record",
            "screen.record", "nfc.read", "usb.read", "usb.pick", "steps.counter", "health.summary", "health.steps", "mediaSessions.read",
            "media.control", "notifications.read", "notification.cancel", "shortcut.pin", "widget.pin", "tile.add", "launcher.status",
            "downloads.save", "downloads.open") + KeecoPublishedDocuments.actions + KeecoPrint.actions +
            KeecoDownloadQueue.actions + KeecoAssistant.actions + KeecoCallScreening.actions + KeecoPackageInstaller.actions +
            KeecoCommunicationRoles.actions + KeecoDevicePolicy.actions + KeecoMagnifierService.actions +
            KeecoWifiSetup.actions + KeecoBluetooth.actions + KeecoNfcTag.actions

        fun available(context: Context?): List<String> {
            if (context == null) return emptyList()
            val pm = context.packageManager
            return actions.filter { action ->
                runCatching {
                    when (action) {
                        "downloads.open" -> KeecoDownloads.intent(pm) != null
                        "downloads.save", in KeecoDownloadQueue.actions -> Build.VERSION.SDK_INT >= 29
                        in KeecoPublishedDocuments.actions -> Build.VERSION.SDK_INT >= 26
                        "maps.open", "maps.lookup" -> KeecoIntents.map("place").resolveActivity(pm) != null
                        "note.create" -> KeecoIntents.note(pm, "title", "body") != null
                        "mail.compose" -> KeecoIntents.compose("user@example.com", "", "").resolveActivity(pm) != null
                        "clock.alarm" -> KeecoIntents.alarm(8, 0, "").resolveActivity(pm) != null
                        "timer.start" -> KeecoIntents.timer(60, "").resolveActivity(pm) != null
                        "camera.capture" -> KeecoCapture.hasCamera(context) && Intent(MediaStore.ACTION_IMAGE_CAPTURE).resolveActivity(pm) != null
                        "speech.recognize" -> Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).resolveActivity(pm) != null
                        "speech.speak" -> pm.queryIntentServices(Intent("android.intent.action.TTS_SERVICE"), 0).isNotEmpty()
                        "audio.record" -> pm.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)
                        in KeecoAssistant.actions -> KeecoAssistant.supported(context)
                        in KeecoWifiSetup.actions -> KeecoWifiSetup.supported(context, action)
                        in KeecoNfcTag.actions -> KeecoNfcTag.supported(context)
                        in KeecoBluetooth.actions -> Build.VERSION.SDK_INT >= 31 && KeecoBluetooth.supported(context, action)
                        in KeecoDevicePolicy.actions -> Build.VERSION.SDK_INT >= 30 && KeecoDevicePolicy.supported(context)
                        in KeecoMagnifierService.actions -> KeecoMagnifierService.supported(context)
                        in KeecoCommunicationRoles.actions -> Build.VERSION.SDK_INT >= 29 && KeecoCommunicationRoles.supported(context, action)
                        in KeecoCallScreening.actions -> Build.VERSION.SDK_INT >= 29 && KeecoCallScreening.supported(context)
                        in KeecoPackageInstaller.actions -> Build.VERSION.SDK_INT >= 26 && KeecoPackageInstaller.supported(context)
                        in KeecoPrint.actions -> pm.hasSystemFeature(PackageManager.FEATURE_PRINTING)
                        "nfc.read" -> pm.hasSystemFeature(PackageManager.FEATURE_NFC)
                        "usb.read", "usb.pick" -> pm.hasSystemFeature(PackageManager.FEATURE_USB_HOST)
                        "steps.counter" -> pm.hasSystemFeature(PackageManager.FEATURE_SENSOR_STEP_COUNTER)
                        "launcher.status" -> Build.VERSION.SDK_INT >= 26 && context.getSystemService(ShortcutManager::class.java) != null
                        "health.steps", "health.summary" -> Build.VERSION.SDK_INT >= 34 && KeecoHealth.available(context)
                        "shortcut.pin" -> Build.VERSION.SDK_INT >= 26 && context.getSystemService(ShortcutManager::class.java).isRequestPinShortcutSupported
                        "widget.pin" -> Build.VERSION.SDK_INT >= 26 && AppWidgetManager.getInstance(context).isRequestPinAppWidgetSupported
                        "tile.add" -> Build.VERSION.SDK_INT >= 33 && context.getSystemService(StatusBarManager::class.java) != null
                        else -> true
                    }
                }.getOrDefault(false)
            }
        }
    }

    val main = Handler(Looper.getMainLooper())
    var review: KeecoRecordChange.Review? = null
    @Volatile var nfcWriteAttempted = false
    var mediaCommandAttempted = false
    @Volatile private var ended = false
    val active get() = !ended && live()
    private val disposals = mutableListOf<() -> Unit>()
    private var foregroundOnly = false

    fun dispose(block: () -> Unit) { disposals.add(block) }
    fun cancel() {
        if (ended) return
        ended = true
        host.lifecycle.removeObserver(this)
        main.removeCallbacksAndMessages(null)
        disposals.asReversed().forEach { runCatching { it() } }
        disposals.clear()
    }

    override fun onStop(owner: LifecycleOwner) {
        if (foregroundOnly) finish("cancelled")
    }

    fun foreground() {
        if (!host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) throw KeecoDeviceData.Refused("foreground_required")
        foregroundOnly = true
    }

    private fun settle(send: () -> Unit) {
        if (Looper.myLooper() != Looper.getMainLooper()) { main.post { settle(send) }; return }
        if (!active) return
        cancel()
        if (live()) send()
    }

    fun finish(status: String, code: String? = null, data: JSONObject? = null) = settle {
        result(JSONObject().put("status", status).put("code", code).put("data", data))
    }
    fun fail(code: String) = finish("failed", code)
    fun data(value: JSONObject) = finish("completed", data = value)
    fun deliver(file: KeecoDeviceFile) = settle { attachment(file) }

    fun guard(work: () -> Unit) {
        if (!active) return
        try { work() }
        catch (refused: KeecoDeviceData.Refused) { fail(refused.code) }
        catch (_: SecurityException) { fail("permission_denied") }
        catch (_: android.content.ActivityNotFoundException) { fail("handler_unavailable") }
        catch (_: Exception) { fail("device_operation_failed") }
    }

    fun later(milliseconds: Long, work: () -> Unit) {
        main.postDelayed({ guard(work) }, milliseconds)
    }

    fun requestRuntime(permission: String, result: (Boolean) -> Unit) {
        request(permission) { granted -> guard { result(granted) } }
    }

    fun launchForResult(intent: Intent, result: (Int, Intent?) -> Unit) {
        launch(intent) { code, payload -> guard { result(code, payload) } }
    }

    fun settings(intent: Intent, returned: () -> Unit) {
        launch(intent) { _, _ -> guard(returned) }
    }

    fun activity(intent: Intent, receive: (Intent?) -> Unit) {
        launch(intent) { code, payload ->
            guard {
                if (code == Activity.RESULT_OK) receive(payload)
                else if (code == Activity.RESULT_CANCELED) finish("cancelled")
                else fail("handler_unavailable")
            }
        }
    }

    private fun afterPermission(work: () -> Unit) {
        val permission = when (action) {
            "camera.capture" -> Manifest.permission.CAMERA
            "audio.record" -> Manifest.permission.RECORD_AUDIO
            "steps.counter" -> if (Build.VERSION.SDK_INT >= 29) Manifest.permission.ACTIVITY_RECOGNITION else null
            else -> null
        }
        if (permission == null || host.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
            work()
            return
        }
        KeecoDeviceAccess.asked(host, arrayOf(permission))
        request(permission) { granted ->
            // Activity results can arrive just before onResume. Never start capture while in the background.
            later(0) {
                if (!granted || host.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) fail("permission_denied")
                else if (!host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) fail("foreground_required")
                else work()
            }
        }
    }

    fun prepare(confirm: (String, String, () -> Unit) -> Unit) = guard {
        if (action == "launcher.status") {
            KeecoLauncher.status(this)
            return@guard
        }
        if (action == "health.steps" || action == "health.summary") {
            if (Build.VERSION.SDK_INT >= 34) KeecoHealth.prepare(this, confirm) else fail("unsupported_os")
            return@guard
        }
        if (action == "usb.pick") {
            KeecoUsb.pick(this)
            return@guard
        }
        if (action == "media.control") {
            KeecoSystemData.control(this, confirm)
            return@guard
        }
        if (action in KeecoNfcTag.actions) {
            KeecoNfcTag.perform(this)
            return@guard
        }
        if (action in KeecoWifiSetup.actions) {
            KeecoWifiSetup.perform(this)
            return@guard
        }
        if (action in KeecoBluetooth.actions) {
            if (Build.VERSION.SDK_INT >= 31) KeecoBluetooth.perform(this, confirm) else fail("unsupported_os")
            return@guard
        }
        if (action in KeecoDevicePolicy.actions) {
            if (Build.VERSION.SDK_INT >= 30) KeecoDevicePolicy.perform(this) else fail("unsupported_os")
            return@guard
        }
        if (action in KeecoMagnifierService.actions) {
            KeecoMagnifierService.perform(this)
            return@guard
        }
        if (action in KeecoCommunicationRoles.actions) {
            if (Build.VERSION.SDK_INT >= 29) KeecoCommunicationRoles.perform(this) else fail("unsupported_os")
            return@guard
        }
        if (action in KeecoCallScreening.actions) {
            if (Build.VERSION.SDK_INT >= 29) KeecoCallScreening.perform(this, confirm) else fail("unsupported_os")
            return@guard
        }
        if (action in KeecoPackageInstaller.actions) {
            if (Build.VERSION.SDK_INT >= 26) KeecoPackageInstaller.perform(this) else fail("unsupported_os")
            return@guard
        }
        if (action in KeecoAssistant.actions) {
            if (Build.VERSION.SDK_INT >= 29) KeecoAssistant.perform(this) else fail("unsupported_os")
            return@guard
        }
        val (title, detail) = when (action) {
            in KeecoDownloadQueue.actions -> KeecoDownloadQueue.confirmation(this)
            "print.jobs" -> "查看打印任务" to "只查看当前账号通过 KeeCo 提交的打印任务，包含文件名与系统返回的状态。"
            "print.cancel" -> "请求取消打印" to KeecoPrint.confirmation(this)
            "downloads.open" -> "打开系统下载列表" to "在系统文件应用中查看下载内容。"
            "downloads.save" -> "保存到系统下载目录" to (input.getString("name") + "（" + input.getLong("sizeBytes") +
                " 字节）\n副本将保存在下载目录的 KeeCo 文件夹，其他应用可能读取。退出账号后仍会保留。")
            "provider.publish" -> "临时发布到系统文件选择器" to (input.getString("name") +
                "\n其他应用可通过系统选择器只读打开这份副本一次，最长保留 10 分钟。已读取的内容可能被另存，无法收回。")
            "provider.list" -> "查看临时共享" to "查看当前账号在系统文件选择器中提供的副本名称和大小。"
            "provider.remove" -> "撤回共享副本" to (KeecoPublishedDocuments.selected(ticket, account, input.getString("ref")).name +
                "\n原附件将保留，已经读取的内容无法收回。")
            "maps.lookup" -> "在地图中查找" to input.getString("query")
            "maps.open" -> "在地图中查看目的地" to (KeecoIntents.coordinates(input) + "\n仅标记目的地，由你在地图中选择路线。")
            "mail.compose" -> "起草邮件" to ("收件人：" + input.getString("to") + "\n主题：" + input.getString("subject") +
                (if (input.has("attachmentId")) "\n附件：" + input.getString("name") else "") + "\n\n" + input.getString("body"))
            "note.create" -> "交给笔记应用" to ("部分应用不会自动填入内容，请核对后保存。\n\n" + input.getString("title") + "\n\n" + input.getString("body"))
            "timer.start" -> {
                val duration = input.getInt("seconds").also { require(it in 1..86400) }
                "设置计时器" to ("%02d:%02d:%02d".format(duration / 3600, duration % 3600 / 60, duration % 60) + "\n" + input.getString("label"))
            }
            "clock.alarm" -> "设置闹钟" to ("%02d:%02d".format(input.getInt("hour"), input.getInt("minute")) + "\n" + input.getString("label"))
            "app.open" -> "打开应用" to input.getString("packageName")
            "camera.capture" -> when (input.optString("kind", "photo")) {
                "photo" -> "拍照" to "拍摄一张照片，确认后作为本次请求的 JPEG 附件。"
                "video" -> {
                    if (Intent(MediaStore.ACTION_VIDEO_CAPTURE).resolveActivity(host.packageManager) == null)
                        throw KeecoDeviceData.Refused("handler_unavailable")
                    "拍摄视频" to "拍摄一段可能含声音的短视频，确认后作为本次请求的附件。"
                }
                else -> error("invalid_kind")
            }
            "audio.record" -> "录制声音" to ("使用麦克风录制，最长 " + seconds() + " 秒。录音会作为本次请求的附件，离开应用会取消。")
            "screen.record" -> "录制屏幕" to ("由你选择录制范围，静音录制 " + seconds() + " 秒，作为本次请求的附件。请隐藏敏感内容，离开应用会取消。")
            "print.pdf" -> "打印 PDF" to ("将文件交给系统打印服务，由你选择打印机和页码。\n" + input.getString("name"))
            "speech.speak" -> "朗读文字" to ("系统语音引擎可能联网。离开应用会停止。\n\n" + input.getString("text"))
            "speech.recognize" -> "识别语音" to "在系统语音界面说话，识别服务可能联网。识别出的文字会交给当前任务。"
            "steps.counter" -> "读取计步器" to "返回开机以来计步传感器的累计读数，不代表今天的步数。"
            "usb.read" -> "查看已连接的 USB 外设" to "仅返回设备类别、厂商和产品编号，不读取外设内容。"
            "nfc.read" -> "读取 NFC 标签" to "继续后请将手机贴近一个标签。仅读取首条文字或网址，不打开链接。"
            "mediaSessions.read" -> "查看播放会话" to "通过通知使用权查看活跃播放器的应用包名和播放状态。"
            "notifications.read" -> "查看 KeeCo 通知" to "查看当前账号安排的待发通知标题和时间，最多 100 条。"
            "notification.cancel" -> "移除 KeeCo 通知" to KeecoDeviceNotifications.notification(host, account, input.getString("ref")).let {
                it.getString("title") + "\n" + it.getString("at")
            }
            "shortcut.pin", "tile.add", "widget.pin" -> KeecoLauncher.review(this)
            else -> error("unsupported")
        }
        confirm(title, detail) {
            guard {
                host.lifecycle.addObserver(this)
                afterPermission {
                    when (action) {
                        "downloads.start" -> if (Build.VERSION.SDK_INT >= 29) KeecoDownloadQueue.start(this) else fail("unsupported_os")
                        "downloads.list" -> KeecoDownloadQueue.list(this)
                        "downloads.cancel" -> KeecoDownloadQueue.cancel(this)
                        "print.jobs" -> KeecoPrint.list(this)
                        "print.cancel" -> KeecoPrint.cancel(this)
                        "downloads.open" -> KeecoDownloads.open(this)
                        "downloads.save" -> if (Build.VERSION.SDK_INT >= 29) KeecoDownloads.save(this) else fail("unsupported_os")
                        "provider.publish" -> {
                            val ref = requireNotNull(publicationRef)
                            KeecoPublishedDocuments.publish(host, ticket, account, ref, input.getString("name"),
                                input.getString("mediaType"), bytes())
                            settle { result(JSONObject().put("status", "completed").put("ref", ref)) }
                        }
                        "provider.list" -> data(KeecoPublishedDocuments.list(ticket, account))
                        "provider.remove" -> {
                            KeecoPublishedDocuments.remove(ticket, account, input.getString("ref"))
                            finish("completed")
                        }
                        "camera.capture" -> KeecoCapture.camera(this)
                        "audio.record" -> KeecoCapture.audio(this, seconds())
                        "screen.record" -> KeecoCapture.screen(this, seconds())
                        "speech.speak" -> KeecoSpeech.speak(this)
                        "speech.recognize" -> KeecoSpeech.recognize(this)
                        "nfc.read" -> KeecoSystemData.readTag(this)
                        "steps.counter" -> KeecoSystemData.steps(this)
                        "print.pdf" -> KeecoPrint.submit(this)
                        "shortcut.pin", "widget.pin", "tile.add" -> KeecoLauncher.request(this)
                        "usb.read", "mediaSessions.read", "notifications.read", "notification.cancel" -> KeecoSystemData.execute(this)
                        else -> KeecoIntents.open(this)
                    }
                }
            }
        }
    }

    private fun seconds() = input.getInt("seconds").also { require(it in 1..60) }
}
