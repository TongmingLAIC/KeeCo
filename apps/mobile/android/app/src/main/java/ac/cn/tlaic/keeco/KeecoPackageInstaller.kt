package ac.cn.tlaic.keeco

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference

class KeecoPackageInstallerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Build.VERSION.SDK_INT >= 26) KeecoPackageInstaller.result(context, intent)
    }
}

internal object KeecoPackageInstaller {
    val actions = setOf("installer.status", "installer.settings", "installer.install", "installer.jobs")
    private const val EXPIRED = "installer_session_expired"
    private const val UNAVAILABLE = "installer_unavailable"
    private const val FAILED = "installer_failed"
    private const val PERMISSION = "installer_permission_required"
    private const val INVALID = "installer_invalid_apk"
    private const val MIME = "application/vnd.android.package-archive"
    private class Permit(val issuer: Any, val owner: String, var until: Long)
    private class Install(val permit: Permit, val task: KeecoSystemTask, val ref: String) {
        val app = task.host.applicationContext
        val signal = CancellationSignal()
        var file: File? = null
        var session: Int? = null
        var sheet: KeecoActionSheet? = null
    }
    private var permit: Permit? = null
    // The live system task owns the installation via its disposal callback. The receiver
    // can settle a persisted session without keeping a departed activity alive.
    private var current: WeakReference<Install>? = null
    private val active get() = current?.get()
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private val expiry = Runnable { synchronized(this) { prune() } }

    private fun picker() = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
        .setType(MIME).putExtra(Intent.EXTRA_LOCAL_ONLY, true)
    @RequiresApi(26)
    private fun settings(context: Context) = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.fromParts("package", context.packageName, null))

    // A device owner can bypass the system installer prompt. Do not expose this flow to a DPC.
    fun supported(context: Context) = !KeecoDevicePolicy.managed && Build.VERSION.SDK_INT >= 26 &&
        picker().resolveActivity(context.packageManager) != null &&
        settings(context).resolveActivity(context.packageManager) != null

    @Synchronized fun update(app: Context, issuer: Any, input: JSONObject) {
        val account = (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
        val until = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        if (account == null || until <= System.currentTimeMillis()) return revoke(issuer)
        val owner = KeecoJobLedger.digest(account.toByteArray())
        prune()
        permit?.let { if (it.issuer !== issuer || it.owner != owner) revoke(it.issuer) }
        if (permit == null) {
            staging(app).listFiles()?.forEach { it.delete() }
            permit = Permit(issuer, owner, until)
        } else permit?.until = until
        prune()
    }

    private fun staging(app: Context) = File(app.cacheDir, "keeco-local-installer")
    private fun prune() {
        main.removeCallbacks(expiry)
        val allowed = permit ?: return
        val duration = allowed.until - System.currentTimeMillis()
        if (duration <= 0L) revoke(allowed.issuer) else main.postDelayed(expiry, duration.coerceAtMost(86400000L))
    }

    @Synchronized fun ticket(issuer: Any, owner: String): Any? {
        prune()
        return permit?.takeIf { it.issuer === issuer && it.owner == KeecoJobLedger.digest(owner.toByteArray()) }
    }

    @Synchronized fun revoke(issuer: Any) {
        if (permit?.issuer !== issuer) return
        permit = null
        main.removeCallbacks(expiry)
        active?.let {
            stop(it)
            main.post { it.task.fail(EXPIRED) }
        }
    }

    private fun allowed(task: KeecoSystemTask) = permit?.takeIf {
        it === task.jobTicket && it.until > System.currentTimeMillis() &&
            it.owner == KeecoJobLedger.digest(task.account.toByteArray())
    }

    @Synchronized private fun live(job: Install) = active === job && job.task.active &&
        allowed(job.task) === job.permit && !job.signal.isCanceled

    @Synchronized private fun stop(job: Install) {
        if (active !== job) return
        current = null
        job.signal.cancel()
        job.file?.delete()
        main.post { job.sheet?.dismiss() }
        job.session?.let { id ->
            runCatching { KeecoPackageInstallerLedger(job.app).settle(job.ref, id, "unavailable") }
            runCatching { job.app.packageManager.packageInstaller.abandonSession(id) }
        }
    }

    @RequiresApi(26)
    @Synchronized fun perform(task: KeecoSystemTask) {
        if (KeecoDevicePolicy.managed) return task.fail(UNAVAILABLE)
        val owner = allowed(task) ?: return task.fail(EXPIRED)
        val host = task.host
        if (task.action != "installer.jobs" && task.input.length() != 0) return task.fail(UNAVAILABLE)
        when (task.action) {
            "installer.status" -> task.data(JSONObject().put("allowed", host.packageManager.canRequestPackageInstalls()))
            "installer.settings" -> {
                host.startActivity(settings(host))
                task.finish("opened")
            }
            "installer.jobs" -> {
                val ref = if (task.input.length() == 0) null else {
                    if (task.input.length() != 1) return task.fail(UNAVAILABLE)
                    (task.input.opt("ref") as? String)?.takeIf(KeecoJobLedger.reference::matches)
                        ?: return task.fail(UNAVAILABLE)
                }
                task.data(KeecoPackageInstallerLedger(host).list(owner.owner, ref, active?.ref))
            }
            "installer.install" -> {
                if (!host.packageManager.canRequestPackageInstalls()) return task.fail(PERMISSION)
                if (active != null) return task.fail("device_busy")
                val ref = task.jobRef?.takeIf(KeecoJobLedger.reference::matches) ?: return task.fail(UNAVAILABLE)
                val job = Install(owner, task, ref)
                task.dispose { stop(job) }
                current = WeakReference(job)
                task.activity(picker()) { result ->
                    val uri = result?.data
                    if (uri == null || result.clipData?.itemCount?.let { it != 1 || result.clipData?.getItemAt(0)?.uri != uri } == true)
                        task.fail(INVALID)
                    else load(job, uri)
                }
            }
            else -> task.fail(UNAVAILABLE)
        }
    }

    @RequiresApi(26)
    private fun load(job: Install, uri: Uri) {
        val task = job.task
        if (!live(job)) return task.fail(EXPIRED)
        val directory = staging(job.app).apply { mkdirs() }
        val file = File.createTempFile("selected-", ".apk", directory)
        job.file = file
        Thread {
            try {
                val apk = KeecoPackageInstallerArchive.read(job.app, uri, file, job.signal)
                main.post { task.guard { review(job, apk) } }
            } catch (failure: Exception) {
                file.delete()
                task.fail((failure as? KeecoDeviceData.Refused)?.code ?: INVALID)
            }
        }.start()
    }

    @RequiresApi(26)
    private fun review(job: Install, apk: KeecoPackageInstallerArchive) {
        val task = job.task
        if (!live(job)) return task.fail(EXPIRED)
        if (!task.host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return task.fail("foreground_required")
        val sheet = KeecoActionSheet(task.host, task.action, "继续安装")
        job.sheet = sheet
        sheet.present("安装或更新 APK", "请仅安装来自可信来源的应用。包名和签名无法保证应用安全。继续后仍需在 Android 中确认。",
            null, false, { task.finish("cancelled") }, apk.review()) {
            task.guard {
                if (!live(job)) task.fail(EXPIRED)
                else if (!task.host.packageManager.canRequestPackageInstalls()) task.fail(PERMISSION)
                else Thread { submit(job, apk) }.start()
            }
        }
    }

    private fun callback(app: Context, ref: String, id: Int) = Intent(app, KeecoPackageInstallerReceiver::class.java)
        .setAction(app.packageName + ".INSTALL_RESULT").setData("keeco-install://session/$id/$ref".toUri())

    @RequiresApi(26)
    private fun submit(job: Install, apk: KeecoPackageInstallerArchive) {
        val app = job.app
        val installer = app.packageManager.packageInstaller
        try {
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(apk.name)
                setSize(apk.file.length())
                if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
                if (Build.VERSION.SDK_INT >= 33) setPackageSource(PackageInstaller.PACKAGE_SOURCE_LOCAL_FILE)
            }
            val id = synchronized(this) {
                if (!live(job)) return
                installer.createSession(params).also { job.session = it }
            }
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, apk.file.length()).use { output ->
                    apk.file.inputStream().use { KeecoPackageInstallerArchive.copy(it, output, job.signal) }
                    session.fsync(output)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val sender = PendingIntent.getBroadcast(app, id, callback(app, job.ref, id), flags).intentSender
                synchronized(this) {
                    if (!live(job)) return
                    if (!app.packageManager.canRequestPackageInstalls()) return job.task.fail(PERMISSION)
                    KeecoPackageInstallerLedger(app).begin(job.ref, job.permit.owner, id, apk)
                    session.commit(sender)
                }
            }
        } catch (failure: Exception) {
            job.task.fail((failure as? KeecoDeviceData.Refused)?.code ?: FAILED)
        } finally { apk.file.delete() }
    }

    @RequiresApi(26)
    @Suppress("DEPRECATION")
    @Synchronized fun result(app: Context, intent: Intent) {
        val parts = intent.data?.pathSegments ?: return
        if (parts.size != 2 || !KeecoJobLedger.reference.matches(parts[1])) return
        val id = parts[0].toIntOrNull() ?: return
        val ref = parts[1]
        if (intent.data != callback(app, ref, id).data || intent.action != app.packageName + ".INSTALL_RESULT" ||
            intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, id) != id) return
        val ledger = KeecoPackageInstallerLedger(app)
        val row = ledger.find(ref, id) ?: return
        val job = active?.takeIf { it.ref == ref && it.session == id }
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, Int.MIN_VALUE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            if (job != null && live(job) && confirm != null &&
                job.task.host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
                runCatching { job.task.host.startActivity(confirm) }.isSuccess) return
            ledger.settle(ref, id, "unavailable")
            runCatching { app.packageManager.packageInstaller.abandonSession(id) }
            job?.task?.fail(UNAVAILABLE)
            return
        }
        val state = when (status) {
            PackageInstaller.STATUS_SUCCESS -> if (intent.getStringExtra(PackageInstaller.EXTRA_PACKAGE_NAME) ==
                row.getString("packageName")) "completed" else "unavailable"
            PackageInstaller.STATUS_FAILURE_ABORTED -> "cancelled"
            else -> "failed"
        }
        ledger.settle(ref, id, state)
        if (job == null) return
        job.session = null
        when {
            !live(job) -> job.task.fail(EXPIRED)
            state == "completed" -> job.task.data(KeecoJobLedger.receipt(ref, state))
            state == "cancelled" -> job.task.finish("cancelled")
            else -> job.task.fail(FAILED)
        }
    }
}
