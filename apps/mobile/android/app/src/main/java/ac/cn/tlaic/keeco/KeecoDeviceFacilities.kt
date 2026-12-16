package ac.cn.tlaic.keeco

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.ContactsContract
import android.provider.CalendarContract
import android.content.ContentUris
import android.content.pm.PackageManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.lang.ref.WeakReference

/** Only the trusted JS realm owns an instance. No renderer JS interface or file URL. */
class KeecoDeviceFacilities {
    companion object {
        private const val LIMIT = 16 * 1024 * 1024
        private val main = Handler(Looper.getMainLooper())
        private var activity = WeakReference<MainActivity>(null)
        private var application: Context? = null
        private var picker: androidx.activity.result.ActivityResultLauncher<androidx.activity.result.PickVisualMediaRequest>? = null
        private var systemPicker: androidx.activity.result.ActivityResultLauncher<Intent>? = null
        private var permissionLauncher: androidx.activity.result.ActivityResultLauncher<Array<String>>? = null
        private var permissionResult: ((Boolean) -> Unit)? = null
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
        @JvmStatic fun share(host: MainActivity, intent: Intent?) = KeecoDeviceAccess.accept(host, intent)
        private val operations get() = KeecoDeviceData.actions + KeecoDeviceSettings.actions + KeecoDeviceFolders.actions + KeecoDeviceAccess.actions
        @JvmStatic fun attach(host: MainActivity) {
            activity = WeakReference(host); application = host.applicationContext
            systemPicker = host.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
                val callback = pickResult; pickResult = null
                callback?.invoke(if (result.resultCode == Activity.RESULT_OK) result.data?.data else null)
            }
            permissionLauncher = host.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
                val callback = permissionResult; permissionResult = null; callback?.invoke(granted.values.any { it })
            }
            picker = host.registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { result ->
                val callback = pickResult; pickResult = null
                callback?.invoke(result)
            }
        }
        @JvmStatic fun detach(host: MainActivity) {
            if (activity.get() !== host) return
            pickResult?.invoke(null); pickResult = null; picker = null; systemPicker = null
            permissionResult?.invoke(false); permissionResult = null; permissionLauncher = null
            uiOwner?.let { it.alive = false; it.dialog?.dismiss() }; uiOwner = null
            activity.clear()
        }
    }
    private class Job(val action: String, val input: JSONObject, val approved: Boolean) {
        @Volatile var alive = true
        @Volatile var result = JSONObject().put("status", "pending")
        var bytes = KeecoChunkBuffer(LIMIT)
        var dialog: AlertDialog? = null
        var presented = false
    }
    private val jobs = mutableMapOf<Int, Job>()
    private var sequence = 0
    private var closed = false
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
            "describe" -> JSONObject().put("actions", org.json.JSONArray(listOf("media.pick", "file.pick", "file.export", "file.share", "contact.pick", "calendar.create", "calendar.list", "sms.compose", "share.text", "clipboard.write", "phone.dial", "browser.open", "signals.pull") + operations + if (Build.VERSION.SDK_INT >= 29) listOf("photo.save") else emptyList<String>()))
                .apply { if (KeecoDeviceAccess.pending) put("shared", true) }
            "close" -> { closed = true; jobs.values.toList().forEach { release(it) }; jobs.clear(); null }
            "start" -> {
                check(!closed && jobs.size < 4)
                val action = input.getString("action")
                require(action in setOf("media.pick", "photo.save", "file.pick", "file.export", "file.share", "contact.pick", "calendar.create", "calendar.list", "sms.compose", "share.text", "clipboard.write", "phone.dial", "browser.open", "signals.pull") || action in operations)
                // Only the trusted realm can say the person approved this exact call, and only for writes whose whole effect its card showed.
                val job = Job(action, input.getJSONObject("input"), input.optBoolean("approved") && action in KeecoDeviceData.approvable); val id = ++sequence; jobs[id] = job
                main.postDelayed({ synchronized(this) { if (jobs[id] === job) { jobs.remove(id); release(job) } } }, 300000)
                // Only the trusted host asks for this, for what the person subscribed to; it shows nothing and needs no screen.
                if (action == "signals.pull") Thread {
                    try { completeData(job, JSONObject().put("status", "completed").put("data", KeecoDeviceSignals.pull(application ?: error("context"), job.input))) }
                    catch (_: Exception) { finish(job, "failed", "data_unavailable") }
                }.start()
                else if (action != "photo.save" && action != "file.export" && action != "file.share") main.post { present(job) }
                id
            }
            "release" -> { jobs.remove(input.getInt("id"))?.let { release(it) }; null }
            else -> {
                val job = jobs[input.getInt("id")] ?: error("expired")
                check(job.alive && !closed)
                when (operation) {
                    "poll" -> job.result
                    "append" -> {
                        check(job.action in setOf("photo.save", "file.export", "file.share") && !job.presented)
                        val data = android.util.Base64.decode(input.getString("data"), android.util.Base64.DEFAULT)
                        synchronized(job) { require(input.getInt("offset") == job.bytes.size() && data.size <= 65536 && job.bytes.size() + data.size <= LIMIT); job.bytes.write(data) }; null
                    }
                    "read" -> synchronized(job) {
                        check(job.action in setOf("media.pick", "file.pick", "photo.fetch", "folder.fetch", "share.receive") && job.result.optString("status") == "completed")
                        android.util.Base64.encodeToString(job.bytes.copyChunk(input.getInt("offset")), android.util.Base64.NO_WRAP)
                    }
                    "present" -> {
                        check(job.action in setOf("photo.save", "file.export", "file.share") && !job.presented && job.bytes.size() > 0)
                        val type = input.getString("mediaType"); require(type.length <= 128 && Regex("^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$").matches(type))
                        if (job.action == "photo.save") require(type in setOf("image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"))
                        job.input.put("mediaType", type); job.input.put("name", input.optString("name", "file").map { if (it == '/' || it == '\\' || it.code < 32) '_' else it }.joinToString("").take(180)); job.presented = true; main.post { present(job) }; null
                    }
                    else -> error("invalid")
                }
            }
        }
        JSONObject().put("value", value ?: JSONObject.NULL).toString()
    } catch (_: Exception) { "{\"error\":\"device_unavailable\"}" }

    private fun release(job: Job) {
        job.alive = false
        synchronized(job) { job.bytes.reset() }
        main.post { job.dialog?.dismiss(); if (uiOwner === job) uiOwner = null }
    }
    private fun present(job: Job) {
        if (!job.alive) return
        val host = activity.get()
        if (host == null || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) { finish(job, "failed", "foreground_required"); return }
        if (uiOwner != null || pickResult != null || permissionResult != null) { finish(job, "failed", "device_busy"); return }
        uiOwner = job
        try {
            when (job.action) {
                "media.pick", "file.pick" -> {
                    pickResult = { uri ->
                        if (uri == null) finish(job, "cancelled")
                        else if (job.alive) Thread {
                            try {
                                require(uri.scheme == "content")
                                val type = host.contentResolver.getType(uri) ?: "application/octet-stream"
                                val name = host.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0)?.take(180) else null } ?: "file"
                                require(job.action == "file.pick" || type.startsWith("image/") || type.startsWith("video/"))
                                val bytes = host.contentResolver.openInputStream(uri)?.use { stream ->
                                    val output = ByteArrayOutputStream(); val buffer = ByteArray(65536)
                                    while (true) { val count = stream.read(buffer); if (count < 0) break; check(job.alive); require(output.size() + count <= LIMIT); output.write(buffer, 0, count) }; output.toByteArray()
                                } ?: error("read")
                                require(bytes.isNotEmpty())
                                synchronized(job) {
                                    if (job.alive) {
                                        job.bytes.write(bytes)
                                        job.result = JSONObject().put("status", "completed").put("mediaType", type).put("name", name).put("sizeBytes", bytes.size)
                                    }
                                }
                                main.post { if (uiOwner === job) uiOwner = null }
                            } catch (_: Exception) { finish(job, "failed", "media_unavailable_or_too_large") }
                        }.start()
                    }
                    if (job.action == "media.pick") picker?.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) ?: error("picker")
                    else systemPicker?.launch(Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE)) ?: error("picker")
                }
                "file.share" -> {
                    // A system URI grant exposes only this user-selected export file.
                    val root = java.io.File(host.filesDir, "exports/office-share").apply { mkdirs() }
                    root.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 3600000 }?.forEach { it.deleteRecursively() }
                    val directory = java.io.File.createTempFile("share-", "", root).apply {
                        if (!delete() || !mkdir()) throw java.io.IOException("share directory unavailable")
                    }
                    val name = job.input.optString("name", "file").map { if (it == '/' || it == '\\' || it.code < 32) '_' else it }.joinToString("").take(180).ifBlank { "file" }
                    require(name.isNotBlank() && name != "." && name != "..")
                    val file = java.io.File(directory, name)
                    file.writeBytes(synchronized(job) { job.bytes.toByteArray() })
                    val uri = androidx.core.content.FileProvider.getUriForFile(host, host.packageName + ".fileprovider", file)
                    val share = Intent(Intent.ACTION_SEND).setType(job.input.getString("mediaType"))
                        .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    share.clipData = android.content.ClipData.newRawUri(name, uri)
                    try { host.startActivity(Intent.createChooser(share, null)); finish(job, "opened") }
                    catch (failure: Exception) { directory.deleteRecursively(); throw failure }
                    // Do not delete on UI job release: the chosen recipient may still be reading.
                    main.postDelayed({ host.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION); directory.deleteRecursively() }, 3600000)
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
                    pickResult = { uri ->
                        if (uri == null) finish(job, "cancelled")
                        else if (job.alive) Thread {
                            try {
                                require(uri.scheme == "content")
                                val contact = host.contentResolver.query(uri, arrayOf(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER), null, null, null)?.use { cursor ->
                                    check(cursor.moveToFirst())
                                    JSONObject().put("name", cursor.getString(0).orEmpty().take(500)).put("phoneNumber", cursor.getString(1).orEmpty().take(100))
                                } ?: error("contact")
                                completeData(job, JSONObject().put("status", "completed").put("contact", contact))
                            } catch (_: Exception) { finish(job, "failed", "contact_unavailable") }
                        }.start()
                    }
                    systemPicker?.launch(Intent(Intent.ACTION_PICK, ContactsContract.CommonDataKinds.Phone.CONTENT_URI)) ?: error("picker")
                }
                "calendar.create" -> {
                    val start = job.input.getLong("startMs"); val end = job.input.getLong("endMs"); interval(start, end)
                    val title = job.input.getString("title"); require(title.length in 1..500)
                    host.startActivity(Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI)
                        .putExtra(CalendarContract.Events.TITLE, title).putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, start).putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end)
                        .putExtra(CalendarContract.Events.DESCRIPTION, job.input.optString("notes").take(8000)).putExtra(CalendarContract.Events.EVENT_LOCATION, job.input.optString("location").take(500)))
                    finish(job, "opened")
                }
                "calendar.list" -> {
                    val start = job.input.getLong("startMs"); val end = job.input.getLong("endMs"); interval(start, end)
                    val within = job.input.optJSONArray("calendars")?.let { list ->
                        require(list.length() <= 50)
                        val ids = (0 until list.length()).map { list.getString(it).also { ref -> require(ref.startsWith("calendar:")) }.substring(9).toLong() }
                        if (ids.isEmpty()) "0" else CalendarContract.Instances.CALENDAR_ID + " IN (" + ids.joinToString(",") + ")"
                    }
                    val format = java.text.DateFormat.getDateTimeInstance()
                    confirm(host, job, "查询手机日历", format.format(java.util.Date(start)) + " — " + format.format(java.util.Date(end))) {
                        if (host.checkSelfPermission(android.Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED) readCalendar(host, job, start, end, within)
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
                    host.startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + numbers.joinToString(";"))).putExtra("sms_body", body))
                    finish(job, "opened")
                }
                "share.text" -> {
                    val text = job.input.getString("text"); require(text.length in 1..8000)
                    host.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), "分享"))
                    finish(job, "opened")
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
                    confirm(host, job, "打开网页", url) { host.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); finish(job, "opened") }
                }
                "folder.grant" -> {
                    pickResult = { uri ->
                        if (uri == null) finish(job, "cancelled")
                        else try { completeData(job, JSONObject().put("status", "completed").put("data", KeecoDeviceFolders.grant(host, uri))) } catch (_: Exception) { finish(job, "failed", "folder_unavailable") }
                    }
                    systemPicker?.launch(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)) ?: error("picker")
                }
                "access.read" -> completeData(job, JSONObject().put("status", "completed").put("data", KeecoDeviceAccess.read(host)))
                "access.request" -> {
                    // The person asked for this on KeeCo's own page; the system's prompt is the confirmation.
                    val name = job.input.getString("permission"); val wanted = KeecoDeviceAccess.runtime(name)
                    val settled = { completeData(job, JSONObject().put("status", "completed").put("data", JSONObject().put("permission", name).put("state", KeecoDeviceAccess.state(host, name)))) }
                    val current = KeecoDeviceAccess.state(host, name)
                    if (current == "granted" || current == "unavailable") settled()
                    else if (wanted.isNotEmpty() && (current != "denied" || wanted.any { host.shouldShowRequestPermissionRationale(it) })) {
                        KeecoDeviceAccess.asked(host, wanted)
                        permissionResult = { _ -> if (job.alive) settled() }
                        permissionLauncher?.launch(wanted) ?: error("permission")
                    } else { host.startActivity(KeecoDeviceAccess.settings(host, name)); finish(job, "opened") }
                }
                "code.copy" -> Thread {
                    try {
                        val code = KeecoDeviceAccess.code(host, job.input.getString("source"), job.input.getString("ref"))
                        main.post { if (job.alive) { runCatching { KeecoDeviceAccess.copy(host, code) }.onSuccess { finish(job, "completed") }.onFailure { finish(job, "failed", "code_unavailable") } } }
                    } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                    catch (_: Exception) { finish(job, "failed", "code_unavailable") }
                }.start()
                "share.receive" -> {
                    val shared = KeecoDeviceAccess.take()
                    if (shared == null) finish(job, "failed", "share_unavailable")
                    else if (shared.file != null) deliver(job, shared.file)
                    else completeData(job, JSONObject().put("status", "completed").put("data", JSONObject().put("text", shared.text)))
                }
                in KeecoDeviceData.actions, in KeecoDeviceSettings.actions, in KeecoDeviceFolders.actions -> {
                    val data: KeecoDeviceOperation = try {
                        when (job.action) { in KeecoDeviceSettings.actions -> KeecoDeviceSettings(host, job.action, job.input); in KeecoDeviceFolders.actions -> KeecoDeviceFolders(host, job.action, job.input); else -> KeecoDeviceData(host, job.action, job.input) }
                    }
                        catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code); return }
                        catch (_: Exception) { finish(job, "failed", "data_unavailable"); return }
                    val perform = {
                        val handoff = data.handoff
                        if (handoff != null) {
                            try { host.startActivity(handoff); finish(job, "opened") } catch (_: Exception) { finish(job, "failed", "handler_unavailable") }
                        } else Thread {
                            try {
                                check(job.alive)
                                val file = data.handover()
                                if (file != null) deliver(job, file) else completeData(job, data.perform().put("status", "completed"))
                            } catch (refused: KeecoDeviceData.Refused) { finish(job, "failed", refused.code) }
                            catch (_: Exception) { finish(job, "failed", "data_unavailable") }
                        }.start()
                    }
                    val authorize = { next: () -> Unit ->
                        if (data.granted) next()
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
                            val preview = data.preview()
                            main.post {
                                if (!job.alive) return@post
                                if (preview == null) finish(job, "failed", "data_unavailable")
                                else if (!host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) finish(job, "failed", "foreground_required")
                                else confirm(host, job, data.title, data.scope, android.widget.ImageView(host).apply { adjustViewBounds = true; maxHeight = host.resources.displayMetrics.heightPixels * 2 / 5; setImageBitmap(preview) }, next)
                            }
                        }.start()
                        else confirm(host, job, data.title, data.scope, null, next)
                    }
                    if (!data.confirms || job.approved) authorize(perform)
                    else if (data.granted || !data.reconfirms) ask { authorize(perform) }
                    else ask { authorize { ask(perform) } }
                }
                "photo.save" -> {
                    if (Build.VERSION.SDK_INT < 29) { finish(job, "failed", "unsupported_os"); return }
                    confirm(host, job, "保存到相册", "将这张图片保存到手机相册。") {
                        Thread {
                            var uri: Uri? = null
                            try {
                                val type = job.input.getString("mediaType")
                                val bytes = synchronized(job) { job.bytes.toByteArray() }; check(job.alive)
                                val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                                require(bounds.outWidth > 0 && bounds.outHeight > 0)
                                val values = ContentValues().apply {
                                    put(MediaStore.Images.Media.DISPLAY_NAME, "KeeCo." + (android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(type) ?: "jpg"))
                                    put(MediaStore.Images.Media.MIME_TYPE, type); put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/KeeCo"); put(MediaStore.Images.Media.IS_PENDING, 1)
                                }
                                uri = host.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: error("save")
                                host.contentResolver.openOutputStream(uri!!)?.use { it.write(bytes) } ?: error("save")
                                check(job.alive)
                                check(host.contentResolver.update(uri!!, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null) == 1)
                                finish(job, "completed")
                            } catch (_: Exception) { uri?.let { runCatching { host.contentResolver.delete(it, null, null) } }; finish(job, "failed", "photo_save_failed") }
                        }.start()
                    }
                }
            }
        } catch (_: Exception) { if (job.action in setOf("media.pick", "file.pick", "file.export", "file.share", "contact.pick", "folder.grant")) pickResult = null; finish(job, "failed", "handler_unavailable") }
    }
    private fun deliver(job: Job, file: KeecoDeviceFile) {
        require(file.bytes.isNotEmpty() && file.bytes.size <= LIMIT)
        synchronized(job) {
            if (job.alive) {
                job.bytes.write(file.bytes)
                job.result = JSONObject().put("status", "completed").put("mediaType", file.mediaType).put("name", file.name).put("sizeBytes", file.bytes.size)
            }
        }
        main.post { if (uiOwner === job) uiOwner = null }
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
    private fun refuse(host: MainActivity, job: Job, data: KeecoDeviceOperation) {
        job.dialog = AlertDialog.Builder(host).setTitle(data.title).setMessage(data.refusal)
            .setNegativeButton("取消") { _, _ -> finish(job, "failed", "permission_denied") }
            .setOnCancelListener { finish(job, "failed", "permission_denied") }
            .setPositiveButton("去设置") { _, _ -> runCatching { host.startActivity(data.settings) }; finish(job, "failed", "permission_denied") }.show()
    }
    private fun confirm(host: MainActivity, job: Job, title: String, message: String, view: android.view.View? = null, perform: () -> Unit) {
        job.dialog = AlertDialog.Builder(host).setTitle(title).setMessage(message).setView(view)
            .setNegativeButton("取消") { _, _ -> finish(job, "cancelled") }
            .setOnCancelListener { finish(job, "cancelled") }
            .setPositiveButton("继续") { _, _ ->
                if (job.alive && host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                    try { perform() } catch (_: Exception) { finish(job, "failed", "device_operation_failed") }
                } else finish(job, "failed", "foreground_required")
            }.show()
    }
}
