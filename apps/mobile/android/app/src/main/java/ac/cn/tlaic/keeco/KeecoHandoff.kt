package ac.cn.tlaic.keeco

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.chooser.ChooserResult
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.json.JSONObject
import java.util.UUID

/** An absent callback cannot distinguish cancellation from a target that already received the request. */
internal class KeecoHandoff(
    private val host: MainActivity,
    private val settings: KeecoDeviceSettings?,
    private val finish: (JSONObject?) -> Unit
) : DefaultLifecycleObserver {
    private val main = Handler(Looper.getMainLooper())
    private var paused = false
    private var closed = false
    private var pending: PendingIntent? = null
    private var previous: Any? = null
    private val key = UUID.randomUUID().toString()
    private val deadline = Runnable { settle(null) }
    private val resumed = Runnable {
        if (!closed && host.lifecycle.currentState == Lifecycle.State.RESUMED)
            settle(settings?.afterReturn(previous))
    }

    fun launch(intent: Intent) {
        val request = if (settings != null) {
            previous = settings.currentValue()
            intent
        } else {
            // Only the system chooser gets this one-shot callback. It must fill in its result.
            val flags = PendingIntent.FLAG_ONE_SHOT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            val callback = PendingIntent.getBroadcast(host, 0,
                Intent(host, KeecoShareSelection::class.java).setAction(key), flags)
            pending = callback
            KeecoShareSelection.waiting[key] = { selected ->
                settle(if (selected) JSONObject().put("outcome", "selected") else null)
            }
            Intent.createChooser(intent, null, callback.intentSender)
        }
        host.lifecycle.addObserver(this)
        host.startActivity(request)
        main.postDelayed(deadline, if (settings == null) 7000 else 12000)
    }

    override fun onPause(owner: LifecycleOwner) {
        paused = true
        main.removeCallbacks(resumed)
    }
    override fun onResume(owner: LifecycleOwner) {
        if (paused) main.postDelayed(resumed, 350)
    }
    override fun onDestroy(owner: LifecycleOwner) = settle(null)

    fun close() {
        if (closed) return
        closed = true
        host.lifecycle.removeObserver(this)
        main.removeCallbacks(deadline)
        main.removeCallbacks(resumed)
        KeecoShareSelection.waiting.remove(key)
        pending?.cancel()
        pending = null
    }

    private fun settle(result: JSONObject?) {
        if (closed) return
        close()
        finish(result)
    }
}

class KeecoShareSelection : BroadcastReceiver() {
    internal companion object {
        val waiting = mutableMapOf<String, (Boolean) -> Unit>()
        fun selected(intent: Intent): Boolean {
            if (Build.VERSION.SDK_INT >= 35 && intent.hasExtra(Intent.EXTRA_CHOOSER_RESULT))
                return intent.getParcelableExtra(Intent.EXTRA_CHOOSER_RESULT, ChooserResult::class.java)?.type ==
                    ChooserResult.CHOOSER_RESULT_SELECTED_COMPONENT
            // Android's legacy signal is the presence of this key. Never read the component.
            return intent.hasExtra(Intent.EXTRA_CHOSEN_COMPONENT)
        }
    }
    override fun onReceive(context: Context, intent: Intent) {
        val callback = waiting.remove(intent.action ?: return) ?: return
        callback(runCatching { selected(intent) }.getOrDefault(false))
    }
}
