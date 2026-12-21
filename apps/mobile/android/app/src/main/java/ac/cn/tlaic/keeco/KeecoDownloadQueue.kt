package ac.cn.tlaic.keeco

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import androidx.annotation.RequiresApi
import okhttp3.Call
import okhttp3.HttpUrl
import org.json.JSONObject
import java.util.UUID

/** The scheduler receives only an opaque one-use token. A dead process cannot replay a URL or an old login. */
internal object KeecoDownloadQueue {
    val actions = setOf("downloads.start", "downloads.list", "downloads.cancel")
    private class Session(val issuer: Any, val owner: String, var expires: Long) { val ticket = Any() }
    private var session: Session? = null
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private val expiry = Runnable { synchronized(this) { prune() } }
    private val active = mutableMapOf<Int, Transfer>()

    class Transfer(
        val app: Context, val ticket: Any, val store: KeecoJobLedger, val row: JSONObject, val url: HttpUrl,
        val id: Int, val token: String
    ) {
        val ref = row.getString("ref")
        val name = row.getString("name")
        var started = false
        var cancelling = false
        var call: Call? = null
        @Volatile var received = 0L
        @Volatile var total: Long? = null
        val scheduler: JobScheduler get() = app.getSystemService(JobScheduler::class.java)
    }

    @Synchronized fun update(issuer: Any, input: JSONObject) {
        prune()
        val owner = input.opt("accountScope") as? String
        val until = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        val old = session
        if (old != null && (old.issuer !== issuer || old.owner != owner || until <= System.currentTimeMillis()))
            revoke(old.issuer)
        if (!owner.isNullOrBlank() && owner.length <= 256 && until > System.currentTimeMillis()) {
            session = (session ?: Session(issuer, owner, until)).also { it.expires = until }
            scheduleExpiry()
        }
    }

    private fun scheduleExpiry() {
        main.removeCallbacks(expiry)
        session?.let { main.postDelayed(expiry, (it.expires - System.currentTimeMillis()).coerceIn(1L, 86400000L)) }
    }

    private fun prune() {
        val current = session ?: return
        if (current.expires <= System.currentTimeMillis()) revoke(current.issuer) else scheduleExpiry()
    }

    @Synchronized fun revoke(issuer: Any) {
        if (session?.issuer !== issuer) return
        session = null
        main.removeCallbacks(expiry)
        for (job in active.values.toList()) interrupt(job)
    }

    @Synchronized fun ticket(issuer: Any, owner: String): Any? {
        prune()
        return session?.takeIf { it.issuer === issuer && it.owner == owner }?.ticket
    }

    private fun authorized(task: KeecoSystemTask): Any {
        prune()
        return session?.takeIf { it.ticket === task.jobTicket && it.owner == task.account }?.ticket
            ?: throw KeecoDeviceData.Refused("job_session_expired")
    }

    private fun unavailable(): Nothing = throw KeecoDeviceData.Refused("download_unavailable")
    private fun source(input: JSONObject): HttpUrl {
        if (!KeecoDownloadSource.validName(input.opt("name") as? String ?: ""))
            throw KeecoDeviceData.Refused("download_invalid_source")
        return KeecoDownloadSource.parse(input.opt("url") as? String ?: "")
            ?: throw KeecoDeviceData.Refused("download_invalid_source")
    }

    @Synchronized fun confirmation(task: KeecoSystemTask): Pair<String, String> {
        authorized(task)
        return when (task.action) {
            "downloads.start" -> {
                val url = source(task.input)
                val raw = task.input.getString("url")
                val fields = mutableListOf(KeecoRecordChange.Field("来源地址", raw))
                if (url.toString() != raw) fields.add(KeecoRecordChange.Field("实际请求地址", url.toString()))
                task.review = KeecoRecordChange.Review(task.input.getString("name"), fields)
                "从公开链接下载" to "最多 128 MiB，不跟随跳转。系统可能在后台使用移动数据。保存到“下载/KeeCo”后，其他应用可能读取，退出账号不会删除已保存的副本。"
            }
            "downloads.cancel" -> {
                val job = target(task)
                val received = job.received
                val total = job.total
                fun size(bytes: Long) = android.text.format.Formatter.formatShortFileSize(job.app, bytes)
                val progress = if (total == null || total <= 0) size(received)
                    else "${(received * 100 / total).coerceAtMost(99L)}% · ${size(received)} / ${size(total)}"
                task.review = KeecoRecordChange.Review(job.name, listOf(
                    KeecoRecordChange.Field("任务编号末 12 位", job.ref.takeLast(12)),
                    KeecoRecordChange.Field("状态", if (job.started) "下载中" else "排队中"),
                    KeecoRecordChange.Field("已接收", progress, true)
                ))
                "取消下载" to "将停止此任务，不会删除已下载完成的文件。"
            }
            else -> "查看下载任务" to "只查看当前账号通过 KeeCo 发起的下载，包含名称、状态和进度。"
        }
    }

    @RequiresApi(29)
    @Synchronized fun start(task: KeecoSystemTask) {
        val ticket = authorized(task)
        val url = source(task.input)
        val app = task.host.applicationContext
        if (active.size >= 4) throw KeecoDeviceData.Refused("download_limit")
        task.foreground()
        val scheduler = app.getSystemService(JobScheduler::class.java)
        val id = generateSequence { UUID.randomUUID().hashCode() and Int.MAX_VALUE }
            .first { it > 0 && !active.containsKey(it) && scheduler.getPendingJob(it) == null }
        val token = UUID.randomUUID().toString()
        val spec = JobInfo.Builder(id, ComponentName(app, KeecoDownloadService::class.java))
            .setExtras(PersistableBundle().apply { putString("token", token) })
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        if (Build.VERSION.SDK_INT >= 34) spec.setUserInitiated(true)
        val store = KeecoJobLedger(app, "download", task.account)
        val ref = checkNotNull(task.jobRef)
        val row = store.reserve(ref, task.input.getString("name"), "queued")
        val job = Transfer(app, ticket, store, row, url, id, token)
        active[id] = job
        if (!task.active || !permitted(job) || runCatching { scheduler.schedule(spec.build()) }.getOrNull() != JobScheduler.RESULT_SUCCESS) {
            finish(job, "failed", "interrupted")
            return task.fail("download_schedule_failed")
        }
        task.data(KeecoJobLedger.receipt(ref, "queued"))
    }

    @Synchronized fun live(token: String) = active.values.any { it.token == token }

    @Synchronized fun claim(id: Int, token: String?): Transfer? {
        val job = active[id] ?: return null
        if (job.token != token || job.started || !permitted(job)) return null
        job.started = true
        job.store.save(job.row.put("state", "running"))
        return job
    }

    @Synchronized fun stop(id: Int, token: String?) {
        val job = active[id]?.takeIf { it.token == token } ?: return
        job.call?.cancel()
        if (job.cancelling) finish(job, "cancelled") else finish(job, "failed", "interrupted")
    }

    private fun interrupt(job: Transfer) {
        stop(job.id, job.token)
        runCatching { job.scheduler.cancel(job.id) }
    }

    private fun progress(job: Transfer, row: JSONObject) {
        row.put("receivedBytes", job.received).put("totalBytes", job.total)
    }

    @Synchronized private fun finish(job: Transfer, state: String, reason: String? = null) {
        if (active[job.id] !== job) return
        active.remove(job.id)
        progress(job, job.row)
        job.call = null
        job.store.save(job.row.put("state", state).put("reason", reason))
    }

    private fun target(task: KeecoSystemTask): Transfer {
        val ticket = authorized(task)
        val ref = task.input.getString("ref")
        return active.values.singleOrNull { it.ticket === ticket && it.ref == ref && !it.cancelling } ?: unavailable()
    }

    @Synchronized fun cancel(task: KeecoSystemTask) {
        val job = target(task)
        if (!task.active) return
        job.cancelling = true
        job.call?.cancel()
        runCatching { job.scheduler.cancel(job.id) }
        val stopped = !job.started && runCatching { job.scheduler.getPendingJob(job.id) == null }.getOrDefault(false)
        if (stopped) finish(job, "cancelled")
        task.data(KeecoJobLedger.receipt(job.ref, if (stopped) "cancelled" else "cancel_requested"))
    }

    @Synchronized fun list(task: KeecoSystemTask) {
        val ticket = authorized(task)
        val store = KeecoJobLedger(task.host, "download", task.account)
        task.data(store.list(task.input) { row ->
            if (row.getString("state") in setOf("queued", "running")) {
                val job = active.values.singleOrNull { it.ticket === ticket && it.ref == row.getString("ref") }
                if (job == null) {
                    // Process death or a stop through Task Manager can omit the service's onStopJob callback.
                    store.save(row.put("state", "unavailable"))
                } else if (!job.started && job.scheduler.getPendingJob(job.id)?.extras?.getString("token") != job.token) {
                    if (job.cancelling) finish(job, "cancelled") else finish(job, "unavailable")
                    row.put("state", job.row.getString("state"))
                } else progress(job, row)
            }
        })
    }

    @Synchronized private fun permitted(job: Transfer): Boolean {
        val lease = session ?: return false
        return active[job.id] === job && !job.cancelling && job.ticket === lease.ticket && lease.expires > System.currentTimeMillis()
    }

    private inline fun <T> storage(work: () -> T): T =
        try { work() } catch (_: Exception) { throw KeecoDownloadSource.Failure("storage") }

    @RequiresApi(29)
    fun execute(job: Transfer, call: Call, notifyProgress: () -> Unit) {
        val resolver = job.app.contentResolver
        var hidden: Uri? = null
        var mayBePublished = false
        var reason = "network"
        try {
            synchronized(this) {
                if (!permitted(job) || job.call != null || !job.started) throw KeecoDownloadSource.Failure("interrupted")
                if (call.request().url != job.url || call.request().method != "GET") throw KeecoDownloadSource.Failure("invalid_source")
                job.call = call
            }
            call.execute().use { response ->
                if (response.code != 200 || !response.header("Content-Encoding", "identity").equals("identity", true))
                    throw KeecoDownloadSource.Failure("http")
                val body = response.body ?: throw KeecoDownloadSource.Failure("http")
                val total = body.contentLength().takeIf { it >= 0L }
                if (total != null && total > KeecoDownloadSource.LIMIT) throw KeecoDownloadSource.Failure("too_large")
                job.total = total
                if (!permitted(job)) throw KeecoDownloadSource.Failure("interrupted")
                val uri = storage { KeecoDownloadStage.create(job.app, job.token) }
                hidden = uri
                storage { checkNotNull(resolver.openOutputStream(uri, "w")) }.use { output ->
                    val stream = body.byteStream()
                    val buffer = ByteArray(65536)
                    while (true) {
                        if (!permitted(job)) throw KeecoDownloadSource.Failure("interrupted")
                        val count = stream.read(buffer)
                        if (count < 0) break
                        if (count == 0 || total != null && job.received + count > total) throw KeecoDownloadSource.Failure("network")
                        if (job.received + count > KeecoDownloadSource.LIMIT) throw KeecoDownloadSource.Failure("too_large")
                        storage { output.write(buffer, 0, count) }
                        job.received += count
                        notifyProgress()
                    }
                    storage { output.flush() }
                }
                if (total != null && total != job.received) throw KeecoDownloadSource.Failure("network")
            }
            // Serialize the last authorization check and publication with account changes and cancellation.
            synchronized(this) {
                if (!permitted(job)) throw KeecoDownloadSource.Failure("interrupted")
                val uri = checkNotNull(hidden)
                mayBePublished = true
                val actual = runCatching { KeecoDownloadStage.publish(job.app, job.token, uri, job.name, job.received) }.getOrNull()
                if (actual == null) finish(job, "unavailable")
                else {
                    job.row.put("name", actual)
                    finish(job, "completed")
                }
            }
        } catch (failure: KeecoDownloadSource.Failure) { reason = failure.reason }
        catch (_: Exception) { reason = "network" }
        finally {
            if (!mayBePublished) {
                if (hidden != null) KeecoDownloadStage.discard(job.app, job.token)
                synchronized(this) {
                    if (job.cancelling) finish(job, "cancelled") else finish(job, "failed", reason)
                }
            }
        }
    }
}
