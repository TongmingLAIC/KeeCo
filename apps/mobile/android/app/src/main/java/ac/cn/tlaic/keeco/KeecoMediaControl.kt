package ac.cn.tlaic.keeco

import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Build
import android.os.SystemClock
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicReference

internal class KeecoMediaControl(private val task: KeecoSystemTask) : DefaultLifecycleObserver {
    companion object {
        private const val MISSING = "media_session_unavailable"
        private const val UNSUPPORTED = "media_command_unavailable"
        private const val READBACK_MS = 2000L

        private fun listener(context: Context) = ComponentName(context, KeecoNotificationListener::class.java)

        private fun requireAccess(context: Context) {
            val granted = if (Build.VERSION.SDK_INT >= 27)
                context.getSystemService(NotificationManager::class.java)?.isNotificationListenerAccessGranted(listener(context)) == true
            else KeecoDeviceAccess.state(context, "notification-access") == "granted"
            if (!granted) throw KeecoDeviceData.Refused("permission_denied")
        }

        private fun sessions(context: Context): List<MediaController> {
            requireAccess(context)
            return context.getSystemService(MediaSessionManager::class.java).getActiveSessions(listener(context))
        }

        internal fun state(value: Int?) = when (value) {
            null -> "unknown"
            PlaybackState.STATE_PLAYING -> "playing"
            PlaybackState.STATE_PAUSED -> "paused"
            PlaybackState.STATE_STOPPED -> "stopped"
            else -> "other"
        }

        fun read(task: KeecoSystemTask) {
            task.foreground()
            Thread {
                task.guard {
                    val controllers = sessions(task.host)
                    val rows = controllers.take(100).map {
                        if (!task.active) return@guard
                        val state = it.playbackState?.let { playback -> state(playback.state) } ?: "other"
                        JSONObject().put("packageName", it.packageName).put("state", state)
                    }
                    requireAccess(task.host)
                    task.data(JSONObject().put("sessions", JSONArray(rows)).put("truncated", controllers.size > 100))
                }
            }.start()
        }

        internal fun confirmed(command: String, state: String, before: Long?, after: Long?) = when (command) {
            "play" -> state == "playing"
            "pause" -> state == "paused"
            "next", "previous" -> before != null && after != null && before != after &&
                before != MediaSession.QueueItem.UNKNOWN_ID.toLong() && after != MediaSession.QueueItem.UNKNOWN_ID.toLong()
            else -> false
        }
    }

    private enum class Stage { RESOLVING, REVIEW, CHECKING, SENT, CLOSED }
    private val stage = AtomicReference(Stage.RESOLVING)
    private val packageName = task.input.getString("packageName")
    private val command = task.input.getString("command")
    private val operation = when (command) {
        "play" -> PlaybackState.ACTION_PLAY to "播放"
        "pause" -> PlaybackState.ACTION_PAUSE to "暂停播放"
        "next" -> PlaybackState.ACTION_SKIP_TO_NEXT to "下一首"
        "previous" -> PlaybackState.ACTION_SKIP_TO_PREVIOUS to "上一首"
        else -> error("command")
    }

    private fun foreground() {
        if (!task.host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) ||
            task.host.getSystemService(KeyguardManager::class.java)?.isDeviceLocked != false)
            throw KeecoDeviceData.Refused("foreground_required")
    }

    private fun player(token: MediaSession.Token): MediaController =
        sessions(task.host).singleOrNull { it.packageName == packageName && it.sessionToken == token }
            ?: throw KeecoDeviceData.Refused(MISSING)

    private data class Candidate(val token: MediaSession.Token, val label: Pair<String, String>)

    private fun candidate(index: Int, item: MediaController): Candidate? {
        val playback = item.playbackState ?: return null
        if (playback.actions and operation.first == 0L) return null
        val status = when (state(playback.state)) {
            "playing" -> "正在播放"
            "paused" -> "已暂停"
            "stopped" -> "已停止"
            else -> "其他状态"
        }
        val route = when (item.playbackInfo?.playbackType) {
            MediaController.PlaybackInfo.PLAYBACK_TYPE_LOCAL -> "本机播放"
            MediaController.PlaybackInfo.PLAYBACK_TYPE_REMOTE -> "远程播放"
            else -> "播放位置未知"
        }
        return Candidate(item.sessionToken, "会话 ${index + 1} · $status" to route)
    }

    private fun supported(player: MediaController): PlaybackState {
        val playback = player.playbackState
        if (playback == null || playback.actions and operation.first == 0L) throw KeecoDeviceData.Refused(UNSUPPORTED)
        return playback
    }

    fun prepare(confirm: (String, String, () -> Unit) -> Unit) {
        require(task.input.length() == 2 && packageName.length in 1..255 &&
            packageName.matches(Regex("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)*")))
        foreground()
        task.dispose {
            stage.set(Stage.CLOSED)
            task.host.lifecycle.removeObserver(this)
        }
        task.later(3000) {
            if (stage.compareAndSet(Stage.RESOLVING, Stage.CLOSED)) task.fail(MISSING)
        }
        Thread {
            task.guard {
                val players = sessions(task.host).filter { it.packageName == packageName }
                if (players.size !in 1..100) throw KeecoDeviceData.Refused(MISSING)
                val candidates = players.mapIndexedNotNull(::candidate)
                if (candidates.isEmpty()) throw KeecoDeviceData.Refused(UNSUPPORTED)
                requireAccess(task.host)
                task.main.post {
                    task.guard review@{
                        if (!stage.compareAndSet(Stage.RESOLVING, Stage.REVIEW)) return@review
                        foreground()
                        task.review = KeecoRecordChange.Review("", listOf(
                            KeecoRecordChange.Field("应用", packageName),
                            KeecoRecordChange.Field("操作", operation.second)
                        ))
                        val hint = "发送后会短时核对播放状态。播放器未确认时，只记录已提交。"
                        fun send(token: MediaSession.Token) = task.guard {
                            if (stage.compareAndSet(Stage.REVIEW, Stage.CHECKING)) submit(token)
                        }
                        if (players.size == 1) confirm("控制媒体播放", hint) { send(candidates.single().token) }
                        else {
                            task.foreground()
                            val sheet = KeecoActionSheet(task.host, task.action)
                            task.dispose { sheet.dismiss() }
                            var chosen: Candidate? = null
                            sheet.presentChoices("控制媒体播放", hint, "选择支持此操作的会话",
                                candidates.map { it.label }, { task.finish("cancelled") }, task.review,
                                select = { chosen = candidates[it] }) { chosen?.let { send(it.token) } }
                        }
                    }
                }
            }
        }.start()
    }

    override fun onPause(owner: LifecycleOwner) = stop("foreground_required")

    private fun stop(code: String) {
        when (stage.getAndSet(Stage.CLOSED)) {
            Stage.SENT -> task.data(receipt())
            Stage.CHECKING -> task.fail(code)
            else -> Unit
        }
    }

    private fun submit(token: MediaSession.Token) {
        foreground()
        task.host.lifecycle.addObserver(this)
        task.later(READBACK_MS + 1000) { stop(MISSING) }
        Thread {
            try {
                if (!task.active || stage.get() != Stage.CHECKING) return@Thread
                val current = player(token)
                val controls = current.transportControls
                val before = supported(current).activeQueueItemId
                requireAccess(task.host)
                val deadline = SystemClock.elapsedRealtime() + READBACK_MS
                // Release must distinguish a command already submitted from an abandoned confirmation.
                synchronized(task) {
                    if (!task.active || !stage.compareAndSet(Stage.CHECKING, Stage.SENT)) return@Thread
                    task.mediaCommandAttempted = true
                    when (command) {
                        "play" -> controls.play()
                        "pause" -> controls.pause()
                        "next" -> controls.skipToNext()
                        "previous" -> controls.skipToPrevious()
                    }
                }
                observe(token, before, deadline)
            } catch (failure: Exception) {
                val code = when (failure) {
                    is KeecoDeviceData.Refused -> failure.code
                    is SecurityException -> "permission_denied"
                    else -> MISSING
                }
                task.main.post { stop(code) }
            }
        }.start()
    }

    private fun receipt(state: String = "unknown", verified: Boolean = false): JSONObject =
        JSONObject().put("outcome", if (verified) "confirmed" else "submitted").put("state", state).apply {
            if (verified && command in setOf("next", "previous")) put("trackChanged", true)
        }

    private fun observe(token: MediaSession.Token, before: Long, deadline: Long) {
        // A callback would also subscribe to metadata. Read only PlaybackState for this exact token.
        while (task.active && stage.get() == Stage.SENT) {
            val left = deadline - SystemClock.elapsedRealtime()
            if (left <= 0) break
            Thread.sleep(minOf(left, 130L))
            if (!task.active || stage.get() != Stage.SENT) return
            val snapshot = player(token).playbackState
            val state = state(snapshot?.state)
            val verified = confirmed(command, state, before, snapshot?.activeQueueItemId)
            if (verified || SystemClock.elapsedRealtime() >= deadline) {
                player(token)
                task.data(receipt(state, verified && SystemClock.elapsedRealtime() <= deadline))
                return
            }
        }
        if (stage.get() == Stage.SENT) task.data(receipt())
    }
}
