package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONObject
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** A cold share can be claimed by the first session. Every bound or in-flight item dies with that session. */
internal class KeecoSharedInbox(
    private val preferences: (Context) -> SharedPreferences = { it.getSharedPreferences("keeco-share", Context.MODE_PRIVATE) },
    private val notifyAvailable: () -> Unit
) {
    private class Session(val issuer: Any, val account: String, val expiresAt: Long)
    private class Item {
        val deadline = SystemClock.elapsedRealtime() + 600000L
        val source = KeecoIncomingFiles.Source()
        @Volatile var active = true
        var files: KeecoIncomingFiles? = null
        var claim: Any? = null
    }

    private val handler = Handler(Looper.getMainLooper())
    private val timer = Runnable { synchronized(this) { prune() } }
    private val items = mutableListOf<Item>()
    private val worker = ThreadPoolExecutor(1, 1, 15, TimeUnit.SECONDS, ArrayBlockingQueue(4))
        .apply { allowCoreThreadTimeOut(true) }
    private var session: Session? = null

    @Synchronized fun update(issuer: Any, input: JSONObject, context: Context? = null) {
        prune()
        // ACTION_SEND can arrive before the trusted runtime restores installations.
        if (input.length() == 1 && input.opt("stopped") == true) {
            clear()
            check(preferences(checkNotNull(context)).edit().putBoolean("stopped", true).commit())
            return
        }
        val account = input.opt("accountScope") as? String
        val expires = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        val old = session
        if (old != null && (old.issuer !== issuer || old.account != account || expires <= System.currentTimeMillis()))
            clear()
        if (!account.isNullOrBlank() && account.length <= 256 && expires > System.currentTimeMillis()) {
            if (context != null && preferences(context).getBoolean("stopped", false)) {
                clear()
                check(preferences(context).edit().remove("stopped").commit())
            }
            session = Session(issuer, account, expires)
            if (old == null && ready() != null) handler.post(notifyAvailable)
        }
        schedule()
    }

    @Synchronized fun close(issuer: Any) {
        if (session == null || session?.issuer === issuer) clear()
    }

    private fun clear() {
        session = null
        handler.removeCallbacks(timer)
        items.toList().forEach { discard(it) }
        worker.queue.clear()
    }

    private fun discard(item: Item) {
        item.active = false
        item.source.cancel()
        item.files?.bytes?.reset()
        item.files = null
        items.remove(item)
    }

    private fun schedule() {
        handler.removeCallbacks(timer)
        val first = items.firstOrNull() ?: return
        val delay = first.deadline - SystemClock.elapsedRealtime()
        handler.postDelayed(timer, session?.let { minOf(delay, it.expiresAt - System.currentTimeMillis()) } ?: delay)
    }

    private fun prune() {
        val current = session
        if (current != null && current.expiresAt <= System.currentTimeMillis()) return clear()
        val now = SystemClock.elapsedRealtime()
        while (items.isNotEmpty() && items.first().deadline <= now) discard(items.first())
        schedule()
    }

    @Synchronized fun accept(context: Context, intent: Intent?) {
        if (intent == null || intent.action !in setOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE) ||
            intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        prune()
        if (preferences(context).getBoolean("stopped", false)) return
        // Preserve order, bound outstanding work and report overflow once instead of replacing a prior share.
        if (items.size > 4) return
        val item = Item()
        items.add(item)
        schedule()
        val app = context.applicationContext
        try {
            if (items.size > 4) throw RejectedExecutionException()
            worker.execute {
                val files = KeecoIncomingFiles.read(app, intent, shared = true, source = item.source) { item.active }
                publish(item, files)
            }
        } catch (_: RejectedExecutionException) {
            publish(item, KeecoIncomingFiles.failure("media_unavailable_or_too_large"))
        }
    }

    private fun ready() = items.firstOrNull { it.claim == null }?.takeIf { it.files != null }

    @Synchronized private fun publish(item: Item, files: KeecoIncomingFiles) {
        prune()
        if (!item.active) return files.bytes.reset()
        if (items.sumOf { it.files?.bytes?.size() ?: 0 } + files.bytes.size() > KeecoDeviceData.LIMIT) {
            files.bytes.reset()
            item.files = KeecoIncomingFiles.failure("media_unavailable_or_too_large")
        } else item.files = files
        if (ready() === item && session != null) handler.post(notifyAvailable)
    }

    @Synchronized fun pending(issuer: Any? = null): Boolean {
        prune()
        return session != null && (issuer == null || session?.issuer === issuer) && ready() != null
    }

    @Synchronized fun claim(issuer: Any, account: String, job: Any): Boolean {
        prune()
        val current = session ?: return false
        if (current.issuer !== issuer || current.account != account) return false
        val item = ready() ?: return false
        item.claim = job
        if (ready() != null) handler.post(notifyAvailable)
        return true
    }

    @Synchronized fun result(job: Any): JSONObject? {
        prune()
        return items.firstOrNull { it.claim === job }?.files?.result
    }

    @Synchronized fun read(job: Any, offset: Int): ByteArray {
        prune()
        val files = items.firstOrNull { it.claim === job }?.files ?: error("expired")
        return files.bytes.copyChunk(offset)
    }

    @Synchronized fun release(job: Any) {
        items.firstOrNull { it.claim === job }?.let { discard(it) }
        schedule()
    }
}
