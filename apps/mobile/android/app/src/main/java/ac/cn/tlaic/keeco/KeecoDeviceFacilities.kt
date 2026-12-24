package ac.cn.tlaic.keeco

import android.app.Activity
import android.app.Dialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.CalendarContract
import android.content.ContentUris
import android.content.pm.PackageManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import org.json.JSONObject
import java.lang.ref.WeakReference

// An explicit device-grant handoff must never fall through to an unrelated browser handler.
internal fun feishuDeviceGrantIntent(uri: Uri): Intent? {
    if (uri.scheme != "https" || uri.encodedAuthority != "applink.feishu.cn" ||
        uri.encodedPath != "/client/web_url/open" || uri.fragment != null ||
        uri.queryParameterNames != setOf("mode", "url") ||
        uri.getQueryParameters("mode") != listOf("window")) return null
    val target = uri.getQueryParameters("url").singleOrNull() ?: return null
    if (!Regex("""https://(?:open\.feishu\.cn/page/cli|accounts\.feishu\.cn/oauth/v1/device/verify)\?user_code=[a-zA-Z0-9_-]{1,128}""").matches(target)) return null
    return Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE).setPackage("com.ss.android.lark")
}

/** Only the trusted JS realm owns an instance. No renderer JS interface or file URL. */
class KeecoDeviceFacilities(private val context: Context? = null) {
    private val issuer = Any()
    private val app get() = context?.applicationContext ?: application
    private val operations get() = KeecoDeviceData.actions + "event.create" + KeecoDeviceSettings.actions + KeecoDeviceFolders.actions +
        KeecoDeviceAccess.actions + KeecoRecordChange.actions + KeecoSystemTask.available(context ?: application)
    companion object {
        private const val LIMIT = 16 * 1024 * 1024
        private val main = Handler(Looper.getMainLooper())
        private var activity = WeakReference<MainActivity>(null)
        private var application: Context? = null
        private val inbox = KeecoSharedInbox { resumeShares() }
        private var systemPicker: androidx.activity.result.ActivityResultLauncher<Intent>? = null
        private var systemAction: androidx.activity.result.ActivityResultLauncher<Intent>? = null
        private var systemResult: ((Int, Intent?) -> Unit)? = null
        private var permissionLauncher: androidx.activity.result.ActivityResultLauncher<Array<String>>? = null
        private var permissionResult: ((Boolean) -> Unit)? = null
        @Volatile private var photoSelection = Any()
        private var pickResult: ((Uri?) -> Unit)? = null
        private var uiOwner: Job? = null
        @JvmStatic fun requestNotifications(result:(Boolean)->Unit) {
            main.post {
                val host=activity.get()
                if(host==null || permissionResult!=null || uiOwner!=null){result(false);return@post}
                if(Build.VERSION.SDK_INT<33 || host.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)==PackageManager.PERMISSION_GRANTED){result(true);return@post}
                val launcher=permissionLauncher
                if(launcher==null){result(false);return@post}
                permissionResult=result
                launcher.launch(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS))
            }
        }
        @JvmStatic fun share(host: MainActivity, intent: Intent?) = inbox.accept(host, intent)
        private val assistantWake = Any()
        @JvmStatic fun resumeAssistant() {
            // The WebView may regain focus before host revalidation. Repeat only the empty wakeup,
            // never the claim, and stop as soon as the page claims it or leaves the foreground.
            main.removeCallbacksAndMessages(assistantWake)
            for (delay in longArrayOf(0, 350, 1500, 4000)) {
                main.postAtTime({
                    val host = activity.get()
                    if (host != null && host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
                        KeecoAssistant.pending(host)) KeecoBridgePlugin.pushAssistantAvailable()
                    else main.removeCallbacksAndMessages(assistantWake)
                }, assistantWake, android.os.SystemClock.uptimeMillis() + delay)
            }
        }
        @JvmStatic fun resumeShares() {
            // The activity's RESUMED event is delivered after onResume returns.
            main.post {
                if (activity.get()?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true && inbox.pending())
                    KeecoBridgePlugin.pushShareAvailable()
            }
        }
        @JvmStatic fun attach(host: MainActivity) {
            activity = WeakReference(host); application = host.applicationContext
            // A new selection keeps the same permission bits. Don't return a preceding
            // album or photo listing after the person has left to change it in Settings.
            host.lifecycle.addObserver(LifecycleEventObserver { _, event ->
                if (event == Lifecycle.Event.ON_STOP) photoSelection = Any()
            })
            val app = host.applicationContext
            Thread {
                KeecoNotificationListener.discardLegacy(app)
                KeecoOutgoingFiles.cleanExpired(app)
                if (Build.VERSION.SDK_INT >= 29) KeecoDownloadStage.recover(app, KeecoDownloadQueue::live)
            }.start()
            systemAction = host.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
                val callback = systemResult; systemResult = null
                callback?.invoke(result.resultCode, result.data)
            }
            systemPicker = host.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
                val callback = pickResult; pickResult = null
                callback?.invoke(if (result.resultCode == Activity.RESULT_OK) result.data?.data else null)
            }
            permissionLauncher = host.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
                val callback = permissionResult; permissionResult = null; callback?.invoke(granted.values.any { it })
            }
        }
        @JvmStatic fun detach(host: MainActivity) {
            if (activity.get() !== host) return
            pickResult?.invoke(null); pickResult = null; systemPicker = null
            permissionResult?.invoke(false); permissionResult = null; permissionLauncher = null
            systemResult = null; systemAction = null
            uiOwner?.let { job ->
                job.alive = false
                job.export?.let { it.settle(cancelled = true); KeecoFilesExportActivity.release(it) }
                job.edit?.let(KeecoFilesExportActivity::releaseEdit)
                job.task?.cancel()
                job.handoff?.close()
                job.source?.cancel()
                job.dialog?.dismiss()
            }
            uiOwner = null
            activity.clear()
        }
    }
    private class Job(val action: String, val input: JSONObject, val approved: Boolean, val agentRead: Boolean, val account: String,
                      val export: KeecoExportBatch?) {
        @Volatile var alive = true
        val write = KeecoWriteAttempt()
        @Volatile var photo: KeecoDeviceData? = null
        @Volatile var library: Pair<Any, KeecoDeviceAccess.VisualMedia>? = null
        @Volatile var readPermission: String? = null
        var signalTicket: KeecoNotificationListener.Ticket? = null
        @Volatile var listenerGrant: String? = null
        @Volatile var result = JSONObject().put("status", "pending")
        var bytes = KeecoChunkBuffer(LIMIT)
        var linkOriginals = false
        var selected = emptyList<Uri>()
        var original: String? = null
        var dialog: Dialog? = null
        var edit: KeecoDeviceFolders? = null
        var stopWaitingForResume: (() -> Unit)? = null
        var presented = false
        @Volatile var task: KeecoSystemTask? = null
        @Volatile var handoff: KeecoHandoff? = null
        val source = if (action == "file.pick" || action == "media.pick") KeecoIncomingFiles.Source() else null
        var ticket: String? = null
        var publicationRef: String? = null
        var jobRef: String? = null
        var jobTicket: Any? = null
        val partCount = export?.total ?: if (action == "file.share") KeecoOutgoingFiles.count(input) else 0
        var parts: List<KeecoOutgoingFiles.Part> = emptyList()
        val needsBytes = partCount > 0 || action in setOf("photo.save", "file.export", "print.pdf", "provider.publish", "downloads.save") ||
            (action == "mail.compose" && input.has("attachmentId"))
    }
    private val jobs = mutableMapOf<Int, Job>()
    private var sequence = 0
    private var closed = false
    private fun checkFolder(job: Job, result: JSONObject) {
        KeecoFolderGrants.requireOwner(job.jobTicket)
        if (result.optString("status") != "completed" || job.action == "folder.revoke") return
        val live = KeecoFolderGrants.list(checkNotNull(app), job.jobTicket)
        fun verify(ref: String) {
            if (ref !in live) throw KeecoDeviceData.Refused(KeecoFolderGrants.UNAVAILABLE)
        }
        when (job.action) {
            "folders.read" -> result.getJSONArray("records").let { records ->
                for (index in 0 until records.length()) verify(records.getJSONObject(index).getString("ref"))
            }
            "folder.grant" -> verify(result.getJSONObject("data").getString("ref"))
            else -> verify(job.input.getString("ref"))
        }
    }

    @Synchronized private fun invalidateFolders() {
        for (job in jobs.values) {
            if (job.action !in KeecoDeviceFolders.actions || job.jobTicket != null &&
                job.jobTicket === KeecoFolderGrants.ticket(issuer, job.account)) continue
            job.dialog?.dismiss()
            if (uiOwner === job) uiOwner = null
            synchronized(job) { job.bytes.reset() }
            finish(job, "failed", KeecoFolderGrants.EXPIRED)
            job.edit?.let(KeecoFilesExportActivity::releaseEdit)
        }
    }

    private fun expired(job: Job, plugin: String) = if (plugin == KeecoNativeSessions.NFC &&
        job.task?.nfcWriteAttempted == true) "nfc_unverified" else KeecoNativeSessions.expired(plugin)

    @Synchronized private fun invalidateNativeSessions() {
        for (job in jobs.values) {
            val plugin = KeecoNativeSessions.plugin(job.action) ?: continue
            if (KeecoNativeSessions.valid(plugin, job.jobTicket)) continue
            job.task?.cancel()
            job.dialog?.dismiss()
            if (uiOwner === job) uiOwner = null
            finish(job, "failed", expired(job, plugin))
        }
    }

    private fun receipt(job: Job): JSONObject {
        val ticket = job.signalTicket
        if (ticket != null && !KeecoNotificationListener.current(ticket))
            return JSONObject().put("status", "failed").put("code", "data_unavailable")
        KeecoNativeSessions.plugin(job.action)?.let { plugin ->
            if (!KeecoNativeSessions.valid(plugin, job.jobTicket))
                return JSONObject().put("status", "failed").put("code", expired(job, plugin))
        }
        val result = job.result
        if (job.export?.expired() == true && result.optString("status") == "pending")
            return KeecoFilesExportActivity.result(job.export, false)
        if (job.action in KeecoDeviceFolders.actions) {
            try { checkFolder(job, result) }
            catch (failure: KeecoDeviceData.Refused) {
                return JSONObject().put("status", "failed").put("code", failure.code)
            }
        }
        if (result.optString("status") != "completed") return result
        job.readPermission?.let { permission ->
            if (app?.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
                job.result = JSONObject().put("status", "failed").put("code", "permission_denied")
                return job.result
            }
        }
        if (job.action == "access.minimum" || job.action == "access.expand") {
            val current = app?.let { KeecoDeviceAccess.requestedResult(it, job.input.getString("permission"), job.action == "access.expand") }
            if (current == null || current.optString("state") != result.getJSONObject("data").optString("state"))
                job.result = JSONObject().put("status", "failed").put("code", "permission_denied")
            return job.result
        }
        if (job.action == "systemNotifications.read" &&
            (job.listenerGrant == null || app?.let(KeecoNotificationListener::listenerGrant) != job.listenerGrant)) {
            job.result = JSONObject().put("status", "failed").put("code", "permission_denied")
            return job.result
        }
        job.library?.let { (version, grant) ->
            if (version !== photoSelection || grant != app?.let(KeecoDeviceAccess::visualMedia)) {
                job.result = JSONObject().put("status", "failed").put("code", "permission_denied")
                return job.result
            }
        }
        try { job.photo?.checkMedia() }
        catch (failure: KeecoDeviceData.Refused) {
            return JSONObject().put("status", "failed").put("code", failure.code)
        }
        if (job.action == "health.steps" || job.action == "health.summary") {
            val task = job.task
            val code = when {
                Build.VERSION.SDK_INT < 34 -> "health_unavailable"
                task == null || task.host !== activity.get() -> "foreground_required"
                else -> KeecoHealth.receiptError(task)
            }
            // A completed query can still be awaiting collection when the activity leaves the foreground.
            if (code != null) {
                job.result = JSONObject().put("status", "failed").put("code", code)
                return job.result
            }
        }
        if (ticket != null) {
            val data = KeecoNotificationListener.receipt(ticket)
            KeecoDeviceSignals.recheck(app, data, ticket)
            return JSONObject().put("status", "completed").put("data", data)
        }
        if (job.action in KeecoCommunicationRoles.actions && (job.jobTicket == null ||
                KeecoCommunicationRoles.ticket(issuer, job.action, job.account) !== job.jobTicket))
            return JSONObject().put("status", "failed").put("code", KeecoCommunicationRoles.EXPIRED)
        if (job.action in KeecoPackageInstaller.actions && (job.jobTicket == null ||
                KeecoPackageInstaller.ticket(issuer, job.account) !== job.jobTicket))
            return JSONObject().put("status", "failed").put("code", "installer_session_expired")
        if (job.action in KeecoCallScreening.actions && !KeecoCallScreening.valid(issuer, job.account, job.jobTicket))
            return JSONObject().put("status", "failed").put("code", "screening_session_expired")
        if (job.action == "assistant.take" && result.optJSONObject("data")?.optBoolean("pending") == true)
            return KeecoAssistant.receipt(job.task) ?: JSONObject().put("status", "failed").put("code", "assistant_session_expired")
        if (job.action != "share.receive") return result
        return inbox.result(job) ?: JSONObject().put("status", "failed").put("code", "share_unavailable")
    }
    private fun finish(job: Job, status: String, code: String? = null) {
        if (!job.alive) return
        job.result = JSONObject().put("status", status).apply { if (code != null) put("code", code) }
        main.post { if (uiOwner === job) uiOwner = null }
    }
    @Synchronized fun call(operation: String, raw: String): String = try {
        require(raw.length <= if (operation == "inspect-image") 6 * 1024 * 1024 else 100000)
        val input = JSONObject(raw)
        val value: Any? = when (operation) {
            "inspect-image" -> {
                check(!closed)
                val bytes = android.util.Base64.decode(input.getString("data"), android.util.Base64.NO_WRAP)
                require(bytes.size <= 4 * 1024 * 1024)
                val format = if (bytes.size >= 8 && bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte()) "png" else if (bytes.size >= 2 && bytes[0] == 0xff.toByte() && bytes[1] == 0xd8.toByte()) "jpeg" else error("image")
                val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                require(bounds.outWidth in 1..16384 && bounds.outHeight in 1..16384 && bounds.outWidth.toLong() * bounds.outHeight <= 16000000)
                val decoded = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: error("decode")
                try { JSONObject().put("format", format).put("width", decoded.width).put("height", decoded.height) } finally { decoded.recycle() }
            }
            "describe" -> {
                val available = operations
                val editors = buildList {
                    app?.let { host ->
                        if (runCatching { KeecoEditors.resolve(host, KeecoContacts.picker()) }.getOrNull() != null) add("contact.pick")
                        if (runCatching { KeecoEditors.resolve(host, KeecoEditors.calendar()) }.getOrNull() != null) add("calendar.create")
                        if (runCatching { KeecoEditors.resolve(host, KeecoEditors.sms()) }.getOrNull() != null) add("sms.compose")
                    }
                }
                JSONObject().put("actions", org.json.JSONArray(listOf("media.pick", "file.pick", "file.export", "files.export", "file.share", "calendar.list", "share.text", "clipboard.write", "phone.dial", "browser.open", "signals.pull") + available + editors + if (Build.VERSION.SDK_INT >= 29) listOf("photo.save") else emptyList<String>()))
                .put("calendarChooser", true)
                .put("signalsClear", true).put("signalsSession", true)
                .put("signalGrants", KeecoNotificationListener.grants(app))
                .apply { if (Build.VERSION.SDK_INT >= 29 && "downloads.start" in available) put("jobsSession", true) }
                .apply {
                    if (app?.let(KeecoDeviceSignals::communicationSignalsPaused) == true) put("communicationSignalsPaused", true)
                    put("foldersSession", true)
                    put("directFiles", true)
                    put("linkOriginals", true)
                    if ("phoneApp.status" in available) put("phoneAppSession", true)
                    if ("messageApp.status" in available) put("messageAppSession", true)
                    if ("installer.status" in available) put("installerSession", true)
                    if ("screening.status" in available) put("screeningSession", true)
                    if ("wifiSetup.status" in available) put("wifiSetupSession", true)
                    if ("ble.status" in available) put("bleSession", true)
                    if ("nfcTag.status" in available) put("nfcTagSession", true)
                    if ("devicePolicy.status" in available) put("devicePolicySession", true)
                    if ("magnifier.status" in available) put("magnifierSession", true)
                    if ("assistant.take" in available) {
                        put("assistantSession", true)
                        if (!closed && app?.let { KeecoAssistant.pending(it, issuer) } == true)
                            put("assistantPending", true)
                    }
                }
                .put("multiShare", true).put("shareSession", true).put("handoffStops", true).apply { if (!closed && inbox.pending(issuer)) put("shared", true) }
            }
            "devicePolicy.session", "magnifier.session", "wifiSetup.session", "ble.session", "nfcTag.session" -> {
                val plugin = operation.substringBefore('.')
                check(!closed && (input.length() == 0 || "$plugin.status" in operations))
                KeecoNativeSessions.update(issuer, plugin, input, ::invalidateNativeSessions)
                null
            }
            "signals.clear" -> {
                check(!closed && input.length() == 0)
                KeecoNotificationListener.clear(checkNotNull(app))
                jobs.values.filter { it.signalTicket != null }.forEach { finish(it, "failed", "data_unavailable") }
                null
            }
            "folders.session" -> {
                check(!closed)
                KeecoFolderGrants.update(issuer, input, ::invalidateFolders)
                null
            }
            "phoneApp.session", "messageApp.session" -> {
                check(!closed && Build.VERSION.SDK_INT >= 29 && operation.substringBefore('.') + ".status" in operations)
                KeecoCommunicationRoles.update(issuer, operation, input)
                null
            }
            "installer.session" -> {
                check(!closed && Build.VERSION.SDK_INT >= 26 && (!KeecoDevicePolicy.managed || input.length() == 0))
                KeecoPackageInstaller.update(checkNotNull(app), issuer, input)
                null
            }
            "screening.session" -> {
                check(!closed && Build.VERSION.SDK_INT >= 29)
                KeecoCallScreening.update(checkNotNull(app), issuer, input)
                null
            }
            "assistant.session" -> {
                check(!closed && "assistant.take" in operations)
                KeecoAssistant.update(checkNotNull(app), issuer, input)
                null
            }
            "jobs.session" -> { check(!closed && Build.VERSION.SDK_INT >= 29); KeecoDownloadQueue.update(issuer, input); null }
            "share.session" -> { check(!closed); inbox.update(issuer, input, app); null }
            "provider.session" -> { check(!closed); KeecoPublishedDocuments.update(issuer, input); null }
            "close" -> {
                closed = true
                KeecoNotificationListener.close(issuer)
                KeecoAssistant.close(issuer)
                KeecoCallScreening.close(issuer)
                KeecoCommunicationRoles.revoke(issuer)
                KeecoFolderGrants.close(issuer)
                KeecoNativeSessions.revoke(issuer)
                if (Build.VERSION.SDK_INT >= 26) KeecoPackageInstaller.revoke(issuer)
                KeecoDownloadQueue.revoke(issuer)
                inbox.close(issuer)
                KeecoPublishedDocuments.revoke(issuer)
                jobs.values.toList().forEach { release(it) }
                jobs.clear()
                null
            }
            "original.open" -> {
                check(!closed && jobs.size < 4)
                val account = input.getString("accountScope")
                val locator = input.getString("locator")
                val context = checkNotNull(app)
                val uri = KeecoSelectedDocuments.resolve(context, locator, account)
                val job = Job("file.pick", JSONObject(), false, false, account, null)
                job.original = locator
                val id = register(job)
                Thread {
                    val files = KeecoIncomingFiles.read(context, Intent().setData(uri), shared = false,
                        source = checkNotNull(job.source)) { job.alive }
                    synchronized(job) {
                        if (job.alive) {
                            job.bytes = files.bytes
                            job.result = files.result
                        } else files.bytes.reset()
                    }
                }.start()
                id
            }
            "original.release" -> {
                check(!closed)
                KeecoSelectedDocuments.release(checkNotNull(app), input.getString("locator"))
                null
            }
            "start" -> {
                check(!closed && jobs.size < 4)
                val action = input.getString("action")
                require(action in setOf("media.pick", "photo.save", "file.pick", "file.export", "files.export", "file.share", "contact.pick", "calendar.create", "calendar.list", "sms.compose", "share.text", "clipboard.write", "phone.dial", "browser.open", "signals.pull") || action in operations)
                val nativePlugin = KeecoNativeSessions.plugin(action)
                val account = if (nativePlugin != null || action in KeecoDeviceNotifications.scoped || action in KeecoPublishedDocuments.actions ||
                    action in KeecoPrint.actions || action in KeecoDownloadQueue.actions || action in KeecoAssistant.actions ||
                    action in KeecoCallScreening.actions || action in KeecoPackageInstaller.actions ||
                    action in KeecoCommunicationRoles.actions || action in KeecoDeviceFolders.actions ||
                    action == "share.receive" || input.has("linkOriginals") || action == "usb.pick" || action == "launcher.status" || action == "access.select" ||
                    action == "access.minimum" || action == "access.expand") {
                    (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 } ?: error("account")
                } else ""
                // The trusted realm binds approval to this person, task and exact arguments.
                // Never accept a marker from inside the request, including for later pages.
                val request = input.getJSONObject("input")
                if (action == "contact.pick" || action == "media.pick") require(request.length() == 0)
                if (action == "usb.pick")
                    require(input.length() == 4 && input.opt("personal") == true && request.length() == 0)
                if (action == "launcher.status")
                    require(input.opt("personal") == true && !input.has("approved") && request.length() == 0)
                if (action == "access.select")
                    require(input.opt("personal") == true && !input.has("approved") &&
                        request.length() == 1 && request.opt("permission") == "photos")
                if (action == "access.minimum")
                    require(input.length() == 4 && input.opt("personal") == true && request.length() == 1 &&
                        KeecoDeviceAccess.minimum(request.getString("permission")) != null)
                if (action == "access.expand")
                    require(input.length() == 4 && input.opt("personal") == true && request.length() == 2 &&
                        KeecoDeviceAccess.expansion(request.getString("permission"), request.getString("from")) != null)
                if (nativePlugin == KeecoNativeSessions.WIFI || nativePlugin == KeecoNativeSessions.NFC)
                    require(request.length() == 0)
                require(action == "file.share" || action == "files.export" || !request.has("additionalAttachmentIds"))
                val agentRead = input.has("agentRead")
                require(!request.has("agentRead") && (!agentRead || KeecoDeviceData.agentRead(action, request, input)))
                if (request.has("preview")) require(request.opt("preview") == true &&
                    action in setOf("photo.fetch", "folder.fetch", "folder.list") && !agentRead && !input.has("approved"))
                if (request.has("file")) {
                    val file = request.getJSONObject("file")
                    require(action == "folder.fetch" && !agentRead && !input.has("approved") && !request.has("preview") &&
                        file.length() == 1 && file.getString("mode") in setOf("read", "open"))
                }
                val approved = KeecoDeviceData.cardApproved(action, request, input)
                val export = if (action == "files.export") {
                    val batch = KeecoFilesExportActivity.parse(request, input.opt("expiresAt"))
                    if (!batch.active()) throw KeecoDeviceData.Refused("file_export_failed")
                    batch
                } else null
                val job = Job(action, request, approved, agentRead, account, export)
                if (input.has("linkOriginals")) {
                    require(input.opt("linkOriginals") == true && input.length() == 4 &&
                        action == "file.pick" && request.length() == 0)
                    job.linkOriginals = true
                }
                if (nativePlugin != null) {
                    require(input.opt("personal") == true && input.opt("approved") != true &&
                        !request.has("approved") && !request.has("personal") && !request.has("accountScope"))
                    job.jobTicket = KeecoNativeSessions.ticket(issuer, nativePlugin, account)
                }
                if (action == "print.pdf" || action == "downloads.start" || action == "installer.install")
                    job.jobRef = (input.opt("jobRef") as? String)?.takeIf(KeecoJobLedger.reference::matches) ?: error("ref")
                if (action in KeecoDeviceFolders.actions)
                    job.jobTicket = KeecoFolderGrants.ticket(issuer, account)
                if (action in KeecoCommunicationRoles.actions) {
                    require(request.length() == 0)
                    job.jobTicket = KeecoCommunicationRoles.ticket(issuer, action, account)
                }
                if (action in KeecoCallScreening.actions)
                    job.jobTicket = KeecoCallScreening.ticket(issuer, account)
                if (action in KeecoPackageInstaller.actions && Build.VERSION.SDK_INT >= 26) {
                    require(action == "installer.jobs" || request.length() == 0)
                    job.jobTicket = KeecoPackageInstaller.ticket(issuer, account)
                }
                if (action in KeecoAssistant.actions) {
                    require(request.length() == 0)
                    job.jobTicket = KeecoAssistant.ticket(issuer, account)
                }
                if (action in KeecoDownloadQueue.actions) job.jobTicket = KeecoDownloadQueue.ticket(issuer, account)
                if (action in KeecoPublishedDocuments.actions) job.ticket = KeecoPublishedDocuments.ticket(issuer, account)
                if (action == "provider.publish") job.publicationRef = input.opt("publicationRef") as? String ?: error("publication")
                val signalTicket = if (action == "signals.pull") KeecoNotificationListener.begin(checkNotNull(app), issuer, input) else null
                job.signalTicket = signalTicket
                val id = register(job)
                // Only the trusted host asks for this, for what the person subscribed to; it shows nothing and needs no screen.
                if (signalTicket != null) Thread {
                    try {
                        val data = KeecoDeviceSignals.pull(checkNotNull(app), job.input, signalTicket)
                        synchronized(this) {
                            if (job.alive && KeecoNotificationListener.current(signalTicket)) {
                                KeecoNotificationListener.complete(checkNotNull(app), signalTicket, data)
                                finish(job, "completed")
                            }
                        }
                    }
                    catch (_: Exception) { finish(job, "failed", "data_unavailable") }
                }.start()
                else if (!job.needsBytes) main.post { present(job) }
                id
            }
            "release" -> jobs.remove(input.getInt("id"))?.let { job ->
                val result = receipt(job)
                val status = result.optString("status")
                release(job)
                val task = job.task
                when {
                    job.export != null && (status == "pending" || result.optString("code") == "file_export_incomplete") ->
                        job.export.settle(cancelled = true)
                    job.action == "nfcTag.write" -> KeecoNdefWrite.releaseStatus(
                        status, result.optString("code"), task?.nfcWriteAttempted == true)
                    job.write.unverified(status, result.optString("code")) ->
                        "write_unverified"
                    status == "pending" && job.handoff != null -> "opened"
                    status != "pending" || task == null -> status
                    job.action == "media.control" && synchronized(task) { task.mediaCommandAttempted } -> "opened"
                    else -> status
                }
            }
            else -> {
                val job = jobs[input.getInt("id")] ?: error("expired")
                check(job.alive && !closed)
                if ((operation == "append" || operation == "present") && job.export?.expired() == true)
                    throw KeecoDeviceData.Refused("file_export_failed")
                when (operation) {
                    "poll" -> receipt(job)
                    "original.retain" -> synchronized(job) {
                        check(job.linkOriginals && job.action == "file.pick" && job.account == input.getString("accountScope") &&
                            job.result.optString("status") == "completed" && job.result.opt("linkOriginals") == true)
                        KeecoSelectedDocuments.retain(checkNotNull(app), input.getString("locator"),
                            job.account, job.selected[input.getInt("index")])
                    }
                    "append" -> {
                        check(job.needsBytes && !job.presented)
                        val data = android.util.Base64.decode(input.getString("data"), android.util.Base64.DEFAULT)
                        synchronized(job) { require(input.getInt("offset") == job.bytes.size() && data.size <= 65536 && job.bytes.size() + data.size <= LIMIT); job.bytes.write(data) }; null
                    }
                    "read" -> synchronized(job) {
                        job.original?.let { KeecoSelectedDocuments.resolve(checkNotNull(app), it, job.account) }
                        if (job.action == "folder.fetch") checkFolder(job, job.result)
                        job.photo?.checkMedia()
                        check(job.action in setOf("media.pick", "file.pick", "photo.fetch", "folder.fetch", "share.receive", "camera.capture", "audio.record", "screen.record") && job.result.optString("status") == "completed")
                        val offset = input.getInt("offset")
                        val chunk = if (job.action == "share.receive") inbox.read(job, offset) else job.bytes.copyChunk(offset)
                        android.util.Base64.encodeToString(chunk, android.util.Base64.NO_WRAP)
                    }
                    "present" -> {
                        check(job.needsBytes && !job.presented && job.bytes.size() > 0)
                        if (job.partCount > 0) {
                            if (job.export != null) {
                                require(input.length() == 2)
                                val files = input.getJSONArray("files")
                                repeat(files.length()) { require(files.getJSONObject(it).length() == 3) }
                            }
                            job.parts = KeecoOutgoingFiles.parts(input, job.partCount, job.bytes.size())
                        } else {
                            require(!input.has("files"))
                            val type = input.getString("mediaType"); require(type.length <= 128 && Regex("^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$").matches(type))
                            if (job.action == "photo.save") require(type in setOf("image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"))
                            if (job.action == "downloads.save") job.input.put("sizeBytes", job.bytes.size())
                            job.input.put("mediaType", type); job.input.put("name", input.optString("name", "file").map { if (it == '/' || it == '\\' || it.code < 32) '_' else it }.joinToString("").take(180))
                        }
                        job.presented = true
                        main.post { present(job) }
                        null
                    }
                    else -> error("invalid")
                }
            }
        }
        JSONObject().put("value", value ?: JSONObject.NULL).toString()
    } catch (failure: Exception) {
        if (operation == "magnifier.session" || operation == "devicePolicy.session" ||
            operation == "wifiSetup.session" || operation == "ble.session" || operation == "nfcTag.session")
            KeecoNativeSessions.revoke(issuer, operation.substringBefore('.'))
        if (operation == "folders.session") KeecoFolderGrants.close(issuer)
        if (operation == "provider.session") KeecoPublishedDocuments.revoke(issuer)
        if (operation == "share.session") inbox.close(issuer)
        if (operation == "assistant.session") app?.let { KeecoAssistant.revoke(it, issuer) }
        if (operation == "phoneApp.session" || operation == "messageApp.session")
            KeecoCommunicationRoles.revoke(issuer, operation)
        if (operation == "installer.session" && Build.VERSION.SDK_INT >= 26) KeecoPackageInstaller.revoke(issuer)
        if (operation == "screening.session") app?.let { KeecoCallScreening.revoke(it, issuer) }
        if (operation == "jobs.session") KeecoDownloadQueue.revoke(issuer)
        if (failure is KeecoDeviceData.Refused &&
            (operation == "read" || failure.code == "file_export_failed" || failure.code == "invalid_request"))
            JSONObject().put("error", failure.code).toString()
        else "{\"error\":\"device_unavailable\"}"
    }

    private fun register(job: Job): Int {
        val id = ++sequence
        jobs[id] = job
        main.postDelayed({ synchronized(this) { if (jobs[id] === job) { jobs.remove(id); release(job) } } }, 300000)
        return id
    }
    private fun release(job: Job) {
        synchronized(job) { job.alive = false }
        job.signalTicket?.let(KeecoNotificationListener::release)
        job.export?.settle(cancelled = true)
        job.source?.cancel()
        if (job.action == "assistant.take") KeecoAssistant.release(job.task)
        synchronized(job) {
            if (job.action == "share.receive") inbox.release(job)
            job.selected = emptyList()
            job.original = null
            job.bytes.reset()
        }
        main.post {
            job.export?.let { KeecoFilesExportActivity.release(it) }
            job.edit?.let(KeecoFilesExportActivity::releaseEdit)
            job.handoff?.close()
            job.stopWaitingForResume?.invoke()
            job.task?.cancel()
            job.dialog?.dismiss()
            if (uiOwner === job) uiOwner = null
        }
    }
    private fun present(job: Job) {
        if (!job.alive) return
        if (job.export?.expired() == true) {
            finish(job, "failed", "file_export_failed")
            return
        }
        KeecoNativeSessions.plugin(job.action)?.let { plugin ->
            if (!KeecoNativeSessions.valid(plugin, job.jobTicket)) {
                finish(job, "failed", KeecoNativeSessions.expired(plugin))
                return
            }
        }
        if (job.action in KeecoDeviceFolders.actions && (job.jobTicket == null ||
                job.jobTicket !== KeecoFolderGrants.ticket(issuer, job.account))) {
            finish(job, "failed", KeecoFolderGrants.EXPIRED)
            return
        }
        val host = activity.get()
        // Launcher3 can keep the document visible throughout a translucent pinning prompt.
        // Wait only for this read, on this activity. Never replay the pinning request.
        if (job.action == "launcher.status" && host?.lifecycle?.currentState == Lifecycle.State.STARTED) {
            val observer = LifecycleEventObserver { _, event ->
                if (event != Lifecycle.Event.ON_RESUME && event != Lifecycle.Event.ON_STOP &&
                    event != Lifecycle.Event.ON_DESTROY) return@LifecycleEventObserver
                job.stopWaitingForResume?.invoke()
                if (event == Lifecycle.Event.ON_RESUME && host === activity.get()) present(job)
                else finish(job, "failed", "foreground_required")
            }
            job.stopWaitingForResume = {
                host.lifecycle.removeObserver(observer)
                job.stopWaitingForResume = null
            }
            host.lifecycle.addObserver(observer)
            return
        }
        if (host == null || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) { finish(job, "failed", "foreground_required"); return }
        if (uiOwner != null || pickResult != null || permissionResult != null || systemResult != null) { finish(job, "failed", "device_busy"); return }
        uiOwner = job
        try {
            when (job.action) {
                in KeecoSystemTask.actions -> {
                    val task = KeecoSystemTask(
                        host, job.action, job.input, job.account, job.ticket, job.publicationRef,
                        job.jobRef, job.jobTicket, { job.alive }, { synchronized(job) { job.bytes.toByteArray() } },
                        { intent, callback ->
                            systemResult = callback
                            try { systemAction?.launch(intent) ?: error("activity") }
                            catch (failure: Exception) { systemResult = null; throw failure }
                        },
                        { permission, callback ->
                            permissionResult = callback
                            try { permissionLauncher?.launch(arrayOf(permission)) ?: error("permission") }
                            catch (failure: Exception) { permissionResult = null; throw failure }
                        },
                        { result -> completeData(job, result) },
                        { file -> deliver(job, file) }
                    )
                    job.task = task
                    task.prepare { title, detail, run ->
                        if (job.approved) run() else confirm(host, job, title, detail, review = task.review, perform = run)
                    }
                }
                "media.pick", "file.pick" -> pickFiles(host, job)
                "file.share" -> shareFiles(host, job)
                "files.export" -> {
                    val batch = requireNotNull(job.export)
                    val review = KeecoRecordChange.Review("", job.parts.mapIndexed { index, part ->
                        KeecoRecordChange.Field("附件 ${index + 1}", part.name)
                    })
                    confirm(host, job, "导出 ${batch.total} 个附件",
                        "只保存副本，同名文件会另存。不会保留文件夹授权。", review = review) {
                        KeecoFilesExportActivity.start(host, batch, job.parts, job.bytes) { completeData(job, it) }
                    }
                }
                "file.export" -> {
                    pickResult = { uri ->
                        if (uri == null) finish(job, "cancelled")
                        else if (job.alive) Thread {
                            try {
                                require(uri.scheme == "content")
                                val bytes = synchronized(job) { job.bytes.toByteArray() }; check(job.alive)
                                host.contentResolver.openOutputStream(uri, "wt")?.use { it.write(bytes); it.flush() } ?: error("write")
                                finish(job, "completed")
                            } catch (_: Exception) { finish(job, "failed", "file_export_failed") }
                        }.start()
                    }
                    systemPicker?.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(job.input.getString("mediaType")).putExtra(Intent.EXTRA_TITLE, job.input.optString("name", "file"))) ?: error("picker")
                }
                "contact.pick" -> {
                    val picker = KeecoEditors.resolve(host, KeecoContacts.picker())
                        ?: return finish(job, "failed", "handler_unavailable")
                    systemResult = { code, data ->
                        if (code != Activity.RESULT_OK) finish(job, "cancelled")
                        else if (job.alive) Thread {
                            try {
                                check(job.alive)
                                val contact = KeecoContacts.selected(host, picker, checkNotNull(data))
                                completeData(job, JSONObject().put("status", "completed").put("contact", contact))
                            } catch (_: Exception) { finish(job, "failed", "contact_unavailable") }
                        }.start()
                    }
                    try { systemAction?.launch(picker) ?: error("picker") }
                    catch (failure: Exception) { systemResult = null; throw failure }
                }
                "calendar.create" -> {
                    val start = job.input.getLong("startMs"); val end = job.input.getLong("endMs"); interval(start, end)
                    val title = job.input.getString("title"); require(title.length in 1..500)
                    val draft = KeecoEditors.calendar()
                        .putExtra(CalendarContract.Events.TITLE, title).putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, start).putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end)
                        .putExtra(CalendarContract.Events.DESCRIPTION, job.input.optString("notes").take(8000)).putExtra(CalendarContract.Events.EVENT_LOCATION, job.input.optString("location").take(500))
                    host.startActivity(KeecoEditors.resolve(host, draft) ?: return finish(job, "failed", "handler_unavailable"))
                    finish(job, "opened")
                }
                "calendar.list" -> {
                    val start = job.input.getLong("startMs"); val end = job.input.getLong("endMs"); interval(start, end)
                    val within = if (!job.input.has("calendars")) null else job.input.getJSONArray("calendars").let { list ->
                        require(list.length() <= 50)
                        val ids = (0 until list.length()).map { list.getString(it).also { ref -> require(ref.startsWith("calendar:")) }.substring(9).toLong() }
                        if (ids.isEmpty()) return completeData(job, JSONObject().put("status", "completed")
                            .put("events", org.json.JSONArray()).put("truncated", false))
                        CalendarContract.Instances.CALENDAR_ID + " IN (" + ids.joinToString(",") + ")"
                    }
                    val format = java.text.DateFormat.getDateTimeInstance()
                    confirm(host, job, "查询手机日历", format.format(java.util.Date(start)) + " — " + format.format(java.util.Date(end))) {
                        if (host.checkSelfPermission(android.Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED) readCalendar(host, job, start, end, within)
                        else if (KeecoDeviceAccess.state(host, "calendar") == "limited") finish(job, "failed", "permission_denied")
                        else {
                            KeecoDeviceAccess.asked(host, arrayOf(android.Manifest.permission.READ_CALENDAR))
                            permissionResult = { granted -> if (granted && job.alive) readCalendar(host, job, start, end, within) else finish(job, "failed", "permission_denied") }
                            permissionLauncher?.launch(arrayOf(android.Manifest.permission.READ_CALENDAR)) ?: error("permission")
                        }
                    }
                }
                "sms.compose" -> {
                    val recipients = job.input.getJSONArray("recipients")
                    require(recipients.length() in 1..10)
                    val numbers = (0 until recipients.length()).map { recipients.getString(it).also(::phone) }
                    val body = job.input.getString("body"); require(body.length in 1..8000)
                    val draft = KeecoEditors.sms(numbers.joinToString(";")).putExtra("sms_body", body)
                    host.startActivity(KeecoEditors.resolve(host, draft) ?: return finish(job, "failed", "handler_unavailable"))
                    finish(job, "opened")
                }
                "share.text" -> {
                    val text = job.input.getString("text"); require(text.length in 1..8000)
                    handoff(host, job, Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text))
                }
                "clipboard.write" -> {
                    val text = job.input.getString("text"); require(text.length in 1..8000)
                    confirm(host, job, "复制文本", text) {
                        (host.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("KeeCo", text)); finish(job, "completed")
                    }
                }
                "phone.dial" -> {
                    val number = job.input.getString("number"); phone(number)
                    confirm(host, job, "打开拨号", number) { host.startActivity(Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", number, null))); finish(job, "opened") }
                }
                "browser.open" -> {
                    val url = job.input.getString("url"); val uri = Uri.parse(url)
                    require(url.length <= 2048 && uri.scheme == "https" && !uri.host.isNullOrEmpty() && uri.userInfo == null)
                    val grant = feishuDeviceGrantIntent(uri)
                    confirm(host, job, if (grant == null) "打开网页" else "打开飞书授权", url) {
                        host.startActivity(grant ?: Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
                        finish(job, "opened")
                    }
                }
                "folder.grant" -> {
                    pickResult = { uri ->
                        // The system picker can return after this job has been released.
                        synchronized(this) {
                            if (job.alive) {
                                if (uri == null) finish(job, "cancelled")
                                else try {
                                    val ref = KeecoFolderGrants.grant(host, job.jobTicket, uri)
                                    Thread {
                                        try {
                                            if (!job.alive) return@Thread
                                            KeecoFolderGrants.requireOwner(job.jobTicket)
                                            val name = KeecoDeviceFolders.name(host, uri)
                                            KeecoFolderGrants.tree(host, job.jobTicket, ref)
                                            val data = JSONObject().put("ref", ref).put("name", name)
                                            completeData(job, JSONObject().put("status", "completed").put("data", data))
                                        } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                                        catch (_: Exception) { finish(job, "failed", KeecoFolderGrants.UNAVAILABLE) }
                                    }.start()
                                } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                                catch (_: Exception) { finish(job, "failed", KeecoFolderGrants.UNAVAILABLE) }
                            }
                        }
                    }
                    systemPicker?.launch(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)) ?: error("picker")
                }
                "access.read" -> completeData(job, JSONObject().put("status", "completed").put("data", KeecoDeviceAccess.read(host)))
                "access.minimum", "access.expand" -> {
                    val name = job.input.getString("permission")
                    val expand = job.action == "access.expand"
                    val row = KeecoDeviceAccess.row(host, name)
                    val wanted = if (expand) {
                        val from = job.input.getString("from")
                        if (!row.optBoolean("canExpand") || row.optString("limitedTo") != from)
                            return finish(job, "failed", "permission_denied")
                        checkNotNull(KeecoDeviceAccess.expansion(name, from))
                    } else {
                        if (!row.optBoolean("canRequestMinimum"))
                            return finish(job, "failed", "permission_denied")
                        arrayOf(checkNotNull(KeecoDeviceAccess.minimum(name)))
                    }
                    val launcher = permissionLauncher ?: return finish(job, "failed", "permission_denied")
                    // The permission group may be granted immediately. Serialize dispatch with release.
                    synchronized(this) {
                        if (!job.alive) return
                        permissionResult = {
                            if (job.alive) {
                                val data = if (activity.get() === host && !host.isDestroyed && !host.isFinishing)
                                    KeecoDeviceAccess.requestedResult(host, name, expand) else null
                                if (data == null) finish(job, "failed", "permission_denied")
                                else completeData(job, JSONObject().put("status", "completed").put("data", data))
                            }
                        }
                        try {
                            launcher.launch(wanted)
                            KeecoDeviceAccess.asked(host, wanted)
                        } catch (_: Exception) {
                            permissionResult = null
                            finish(job, "failed", "permission_denied")
                        }
                    }
                }
                "access.select" -> {
                    if (!KeecoDeviceAccess.visualMedia(host).canReselect)
                        return finish(job, "failed", "permission_denied")
                    // Request the system's reselection dialog only on the person's explicit tap.
                    // Its callback does not distinguish keeping a selection from changing it.
                    val launcher = permissionLauncher ?: return finish(job, "failed", "picker_unavailable")
                    permissionResult = {
                        if (job.alive && activity.get() === host && !host.isDestroyed) finish(job, "opened")
                    }
                    try {
                        photoSelection = Any()
                        launcher.launch(KeecoDeviceAccess.runtime("photos"))
                    } catch (_: Exception) {
                        permissionResult = null
                        finish(job, "failed", "picker_unavailable")
                    }
                }
                "access.request" -> {
                    // The person asked for this on KeeCo's own page; the system's prompt is the confirmation.
                    val name = job.input.getString("permission"); val wanted = KeecoDeviceAccess.runtime(name)
                    val settled = { completeData(job, JSONObject().put("status", "completed").put("data", JSONObject().put("permission", name).put("state", KeecoDeviceAccess.state(host, name)))) }
                    val current = KeecoDeviceAccess.state(host, name)
                    if (current == "unavailable") settled()
                    else if (wanted.isNotEmpty() && current == "not-determined") {
                        KeecoDeviceAccess.asked(host, wanted)
                        permissionResult = { _ -> if (job.alive) settled() }
                        permissionLauncher?.launch(wanted) ?: error("permission")
                    } else if (KeecoDeviceAccess.manage(host, name)) finish(job, "opened")
                    else finish(job, "failed", "handler_unavailable")
                }
                "code.copy" -> Thread {
                    try {
                        val source = job.input.getString("source")
                        if (source == "notification") bindListener(host, job)
                        val code = KeecoDeviceAccess.code(host, source, job.input.getString("ref"))
                        main.post {
                            if (!job.alive) return@post
                            val allowed = if (source == "notification")
                                job.listenerGrant != null && job.listenerGrant == KeecoNotificationListener.listenerGrant(host)
                            else host.checkSelfPermission(android.Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
                            if (!allowed) finish(job, "failed", "permission_denied")
                            else runCatching { KeecoDeviceAccess.copy(host, code) }
                                .onSuccess { finish(job, "completed") }.onFailure { finish(job, "failed", "code_unavailable") }
                        }
                    } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                    catch (_: Exception) { finish(job, "failed", "code_unavailable") }
                }.start()
                "share.receive" -> synchronized(job) {
                    if (job.alive && inbox.claim(issuer, job.account, job)) finish(job, "completed")
                    else finish(job, "failed", "share_unavailable")
                }
                "event.create", in KeecoDeviceData.actions, in KeecoDeviceSettings.actions, in KeecoDeviceFolders.actions, in KeecoRecordChange.actions -> {
                    val data: KeecoDeviceOperation = try {
                        when (job.action) {
                            "event.create" -> KeecoEventCreation(host, job.input) { markWrite(host, job) }
                            in KeecoDeviceSettings.actions -> KeecoDeviceSettings(host, job.action, job.input) { markWrite(host, job) }
                            in KeecoDeviceFolders.actions -> KeecoDeviceFolders(host, job.action, job.input, job.jobTicket) { job.alive }
                            in KeecoRecordChange.actions -> KeecoRecordChange(host, job.action, job.input) { markWrite(host, job) }
                            else -> KeecoDeviceData(host, job.action, job.input, job.account,
                                continueWrite = { markWrite(host, job, continuing = true) },
                                beforeWrite = { markWrite(host, job) })
                                .also { if (it.pictured) job.photo = it }
                        }
                    }
                        catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code); return }
                        catch (_: Exception) { finish(job, "failed", "data_unavailable"); return }
                    if (data is KeecoDeviceData && data.emptyCalendarScope)
                        return completeData(job, data.perform().put("status", "completed"))
                    val perform: () -> Unit = {
                        val intent = data.handoff
                        if (intent != null) {
                            handoff(host, job, intent, data as KeecoDeviceSettings)
                        } else Thread {
                            try {
                                check(job.alive)
                                if (data is KeecoDeviceData) job.readPermission = data.readPermission()
                                if (job.action == "systemNotifications.read") bindListener(host, job)
                                if (job.action == "photos.read" || job.action == "albums.read")
                                    job.library = photoSelection to KeecoDeviceAccess.visualMedia(host)
                                if (data is KeecoDeviceFolders && data.openOriginal) {
                                    val view = data.viewOriginal()
                                    main.post {
                                        if (!job.alive) return@post
                                        try {
                                            data.checkAccess()
                                            handoff(host, job, view)
                                        } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                                        catch (_: Exception) { finish(job, "failed", "handler_unavailable") }
                                    }
                                } else {
                                    val file = data.handover()
                                    if (file != null) deliver(job, file) else completeData(job, data.perform().put("status", "completed"))
                                }
                            } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                            catch (_: Exception) { finish(job, "failed", if (job.write.started) "write_unverified" else "data_unavailable") }
                        }.start()
                    }
                    val authorize = { next: () -> Unit ->
                        if (data.granted) next()
                        else if (KeecoDeviceAccess.requiresExpansion(host, data.permissions))
                            finish(job, "failed", "permission_denied")
                        else if (data.permissions.isEmpty()) refuse(host, job, data)
                        else {
                            // After a first refusal the system stops offering the prompt, and only settings can allow it.
                            val offered = data.permissions.any { host.shouldShowRequestPermissionRationale(it) }
                            KeecoDeviceAccess.asked(host, data.permissions)
                            permissionResult = { _ ->
                                if (job.alive) {
                                    if (data.granted) next()
                                    else if (!offered && data.permissions.none { host.shouldShowRequestPermissionRationale(it) }) refuse(host, job, data)
                                    else finish(job, "failed", "permission_denied")
                                }
                            }
                            permissionLauncher?.launch(data.permissions) ?: error("permission")
                        }
                    }
                    val ask = { next: () -> Unit ->
                        if (data.pictured && data.granted) Thread {
                            val preview = try { data.preview() }
                            catch (refused: KeecoDeviceData.Refused) {
                                finish(job, "failed", refused.code)
                                return@Thread
                            } catch (_: Exception) { null }
                            main.post {
                                if (!job.alive) return@post
                                if (preview == null) finish(job, "failed", "data_unavailable")
                                else if (!host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) finish(job, "failed", "foreground_required")
                                else confirm(host, job, data.title, data.scope, thumbnail(host, preview), perform = next)
                            }
                        }.start()
                        else confirm(host, job, data.title, data.scope, perform = next)
                    }
                    if (job.agentRead || job.action == "location.read" && job.approved) {
                        require(data is KeecoDeviceData)
                        if (data.granted) perform() else firstRead(host, job, data, perform)
                    } else if (data is KeecoEventCreation || data is KeecoRecordChange ||
                        data is KeecoDeviceSettings && data.privilegedWrite ||
                        data is KeecoDeviceFolders && data.confirms && !job.approved) authorize {
                        // Read the target off the UI thread. Its session can expire during the query.
                        Thread {
                            try {
                                if (job.alive) {
                                    val automatic = data is KeecoEventCreation && data.prepare(job.approved)
                                    val review = data.scope
                                    main.post {
                                        if (!job.alive) return@post
                                        if (!host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) finish(job, "failed", "foreground_required")
                                        else try {
                                            if (data is KeecoDeviceFolders) data.checkAccess()
                                            if (data is KeecoDeviceFolders && data.canRequestEdit) {
                                                confirmOriginal(host, job, data, review, perform)
                                            } else if (automatic) perform()
                                            else if (data is KeecoEventCreation) {
                                                job.dialog = KeecoActionSheet(host, job.action, "保存日程").also { sheet ->
                                                    sheet.presentCalendar(data, { finish(job, "cancelled") }, perform)
                                                }
                                            } else confirm(host, job, data.title, review, review = (data as? KeecoRecordChange)?.review, perform = perform)
                                        } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                                        catch (_: Exception) { finish(job, "failed", "data_unavailable") }
                                    }
                                }
                            } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                            catch (_: Exception) { finish(job, "failed", "data_unavailable") }
                        }.start()
                    }
                    else if (data.pictured && !data.granted) finish(job, "failed", "permission_denied")
                    else if (!data.confirms || job.approved) authorize(perform)
                    else ask { authorize(perform) }
                }
                "photo.save" -> {
                    if (Build.VERSION.SDK_INT < 29) return finish(job, "failed", "unsupported_os")
                    val type = job.input.getString("mediaType")
                    Thread {
                        val preview = try {
                            KeecoPhotoSave.preview(synchronized(job) { job.bytes.toByteArray() }, type)
                        } catch (_: Exception) {
                            finish(job, "failed", "photo_save_failed")
                            return@Thread
                        }
                        main.post {
                            if (!job.alive) return@post
                            if (host !== activity.get() || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
                                return@post finish(job, "failed", "foreground_required")
                            confirm(host, job, "保存到相册", "保存图片副本，无需读取其他照片。", thumbnail(host, preview)) {
                                Thread {
                                    try {
                                        val bytes = synchronized(job) { job.bytes.toByteArray() }
                                        KeecoPhotoSave.save(host, type, bytes, { job.alive }) { markWrite(host, job) }
                                        finish(job, "completed")
                                    } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                                    catch (_: Exception) { finish(job, "failed", if (job.write.started) "write_unverified" else "photo_save_failed") }
                                }.start()
                            }
                        }
                    }.start()
                }
            }
        } catch (_: Exception) { if (job.action in setOf("media.pick", "file.pick", "file.export", "file.share", "contact.pick", "folder.grant")) pickResult = null; finish(job, "failed", "handler_unavailable") }
    }
    private fun markWrite(host: MainActivity, job: Job, continuing: Boolean = false) = synchronized(job) {
        val foreground = host === activity.get() && !host.isFinishing && !host.isDestroyed &&
            host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        job.write.checkStep(job.alive, foreground, continuing)
    }

    private fun thumbnail(host: MainActivity, preview: android.graphics.Bitmap) = android.widget.ImageView(host).apply {
        adjustViewBounds = true
        maxHeight = host.resources.displayMetrics.heightPixels * 2 / 5
        setPadding(0, (host.resources.displayMetrics.density * 18).toInt(), 0, 0)
        setImageBitmap(preview)
    }

    private fun shareFiles(host: MainActivity, job: Job) {
        val app = host.applicationContext
        Thread {
            val outgoing = try {
                KeecoOutgoingFiles.prepare(app, job.parts, job.bytes) { job.alive }
            } catch (_: Exception) {
                finish(job, "failed", "data_unavailable")
                return@Thread
            }
            main.post {
                if (!job.alive || activity.get() !== host || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                    Thread { outgoing.discard() }.start()
                    finish(job, "failed", "foreground_required")
                    return@post
                }
                if (handoff(host, job, outgoing.intent)) outgoing.expire()
                else Thread { outgoing.discard() }.start()
            }
        }.start()
    }

    @Synchronized private fun handoff(host: MainActivity, job: Job, intent: Intent, settings: KeecoDeviceSettings? = null): Boolean {
        if (!job.alive) return false
        if (host !== activity.get() || host.lifecycle.currentState != Lifecycle.State.RESUMED) {
            finish(job, "failed", "foreground_required")
            return false
        }
        val observer = KeecoHandoff(host, settings) { data ->
            if (data == null || job.action == "folder.fetch") finish(job, "opened")
            else completeData(job, JSONObject().put("status", "completed").put("data", data))
        }
        return try {
            observer.launch(intent)
            job.handoff = observer
            true
        } catch (_: Exception) {
            observer.close()
            finish(job, "failed", "handler_unavailable")
            false
        }
    }

    private fun pickFiles(host: MainActivity, job: Job) {
        val media = job.action == "media.pick"
        val intent = if (media)
            ActivityResultContracts.PickMultipleVisualMedia(KeecoIncomingFiles.MAX_FILES).createIntent(
                host, androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)
            )
        else Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        if (job.linkOriginals) intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        val app = host.applicationContext
        systemResult = { code, data ->
            if (code != Activity.RESULT_OK) finish(job, "cancelled")
            else if (data == null) finish(job, "failed", "media_unavailable_or_too_large")
            else if (job.linkOriginals && !KeecoSelectedDocuments.supports(data.flags))
                finish(job, "failed", "file_original_unavailable")
            else if (job.alive) Thread {
                val files = KeecoIncomingFiles.read(app, data, shared = false, mediaOnly = media,
                    source = checkNotNull(job.source)) { job.alive }
                val selected = if (job.linkOriginals && files.result.optString("status") == "completed")
                    KeecoIncomingFiles.streams(data, false) else emptyList()
                synchronized(job) {
                    if (job.alive) {
                        job.selected = selected
                        if (job.linkOriginals) files.result.put("linkOriginals", true)
                        job.bytes = files.bytes
                        job.result = files.result
                    } else files.bytes.reset()
                }
                main.post { if (uiOwner === job) uiOwner = null }
            }.start()
        }
        try { systemAction?.launch(intent) ?: error("picker") }
        catch (failure: Exception) { systemResult = null; throw failure }
    }
    private fun deliver(job: Job, file: KeecoDeviceFile) {
        val direct = job.action == "folder.fetch" && job.input.optJSONObject("file")?.optString("mode") == "read"
        require((direct || file.bytes.isNotEmpty()) && file.bytes.size <= LIMIT)
        val digest = if (direct) java.security.MessageDigest.getInstance("SHA-256").digest(file.bytes).toHexString() else null
        synchronized(job) {
            if (job.alive) {
                job.bytes.write(file.bytes)
                job.result = JSONObject().put("status", "completed").put("mediaType", file.mediaType).put("name", file.name).put("sizeBytes", file.bytes.size).apply {
                    if (direct) put("digest", digest).put("writable", false).put("canOpen", true)
                }
            }
        }
        main.post { if (uiOwner === job) uiOwner = null }
    }
    private fun bindListener(host: MainActivity, job: Job) {
        KeecoNotificationListener.connect(host)
        job.listenerGrant = KeecoNotificationListener.listenerGrant(host) ?: throw KeecoDeviceData.Refused("permission_denied")
    }

    private fun completeData(job: Job, result: JSONObject) {
        if (job.alive) job.result = result
        main.post { if (uiOwner === job) uiOwner = null }
    }
    private fun interval(start: Long, end: Long) { require(start >= 0 && end <= 4102444800000L && end > start && end - start <= 31L * 86400000) }
    private fun readCalendar(host: MainActivity, job: Job, start: Long, end: Long, within: String?) {
        Thread {
            try {
                check(job.alive)
                val uri = CalendarContract.Instances.CONTENT_URI.buildUpon().also { ContentUris.appendId(it, start); ContentUris.appendId(it, end) }.build()
                val events = org.json.JSONArray(); var truncated = false
                host.contentResolver.query(uri, arrayOf(CalendarContract.Instances.TITLE, CalendarContract.Instances.BEGIN, CalendarContract.Instances.END, CalendarContract.Instances.ALL_DAY, CalendarContract.Instances.EVENT_LOCATION), within, null, CalendarContract.Instances.BEGIN + " ASC")?.use { cursor ->
                    while (cursor.moveToNext()) {
                        check(job.alive)
                        if (events.length() == 100) { truncated = true; break }
                        events.put(JSONObject().put("title", cursor.getString(0).orEmpty().take(200)).put("startMs", cursor.getLong(1)).put("endMs", cursor.getLong(2)).put("allDay", cursor.getInt(3) != 0).put("location", cursor.getString(4).orEmpty().take(200)))
                    }
                } ?: error("calendar")
                completeData(job, JSONObject().put("status", "completed").put("events", events).put("truncated", truncated))
            } catch (_: Exception) { finish(job, "failed", "calendar_unavailable") }
        }.start()
    }
    private fun phone(value: String) { require(Regex("^\\+?[0-9][0-9 ()-]{0,31}$").matches(value)) }
    private fun firstRead(host: MainActivity, job: Job, data: KeecoDeviceData, perform: () -> Unit) {
        synchronized(this) {
            if (!job.alive) return
            val wanted = data.firstReadPermissions()
            val launcher = permissionLauncher
            if (launcher == null || wanted.isEmpty() || wanted.any { host.shouldShowRequestPermissionRationale(it) })
                return finish(job, "failed", "permission_denied")
            permissionResult = {
                if (job.alive) {
                    if (activity.get() === host && !host.isFinishing && !host.isDestroyed && data.granted) perform()
                    else finish(job, "failed", "permission_denied")
                }
            }
            try {
                launcher.launch(wanted)
                KeecoDeviceAccess.asked(host, wanted)
            } catch (_: Exception) {
                permissionResult = null
                finish(job, "failed", "permission_denied")
            }
        }
    }

    private fun refuse(host: MainActivity, job: Job, data: KeecoDeviceOperation) {
        job.dialog = KeecoActionSheet(host, job.action).also { sheet ->
            sheet.present(data.title, data.refusal, null, true, { finish(job, "failed", "permission_denied") }) {
                if (job.alive && host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) runCatching { host.startActivity(data.settings) }
                finish(job, "failed", "permission_denied")
            }
        }
    }
    private fun confirm(host: MainActivity, job: Job, title: String, message: String, view: android.view.View? = null, review: KeecoRecordChange.Review? = null, perform: () -> Unit) {
        val primary = when {
            job.input.opt("preview") == true -> "在会话中预览"
            job.input.optJSONObject("file")?.optString("mode") == "open" -> "选择应用"
            job.input.optJSONObject("file")?.optString("mode") == "read" -> "查看原文件"
            else -> null
        }
        job.dialog = KeecoActionSheet(host, job.action, primary).also { sheet ->
            sheet.present(title, message, view, false, {
                if (job.export?.expired() == true) finish(job, "failed", "file_export_failed")
                else finish(job, "cancelled")
            }, review) {
                if (job.alive && host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                    try { perform() } catch (_: Exception) { finish(job, "failed", "device_operation_failed") }
                } else finish(job, "failed", "foreground_required")
            }
        }
    }
    private fun confirmOriginal(host: MainActivity, job: Job, document: KeecoDeviceFolders, detail: String, view: () -> Unit) {
        var edit = false
        job.dialog = KeecoActionSheet(host, job.action, "继续").also { sheet ->
            sheet.presentChoices(document.title, detail, "打开方式", listOf(
                "只读查看" to "仅授予所选应用临时读取权限。",
                "在其他应用编辑原件" to "所选应用将获得这个文件的临时读写权限，可直接修改原件。"
            ), reject = { finish(job, "cancelled") }, preselect = true, select = { edit = it == 1 }) {
                if (!job.alive) return@presentChoices
                if (host !== activity.get() || host.lifecycle.currentState != Lifecycle.State.RESUMED)
                    return@presentChoices finish(job, "failed", "foreground_required")
                try {
                    document.checkAccess()
                    if (!edit) view()
                    else {
                        job.edit = document
                        KeecoFilesExportActivity.edit(host, document) { status, code ->
                            if (job.alive && job.result.optString("status") == "pending") finish(job, status, code)
                        }
                    }
                } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                catch (_: Exception) { finish(job, "failed", "picker_unavailable") }
            }
        }
    }
}
