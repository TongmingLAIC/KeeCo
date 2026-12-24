package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.OutcomeReceiver
import android.telecom.Call
import android.telecom.CallAudioState
import android.telecom.CallEndpoint
import android.telecom.CallEndpointException
import android.telecom.InCallService
import android.telecom.PhoneAccountHandle
import android.telecom.PhoneAccountSuggestion
import android.telecom.TelecomManager
import android.telecom.VideoProfile
import android.widget.Toast
import androidx.annotation.RequiresApi
import androidx.core.os.BundleCompat
import java.lang.ref.WeakReference
import java.util.UUID

internal data class KeecoPhoneCall(
    val token: String, val state: Int, val number: String, val line: String,
    val connected: Long, val canHold: Boolean, val accounts: Map<PhoneAccountHandle, String>
) {
    val ringing get() = state == Call.STATE_RINGING ||
        Build.VERSION.SDK_INT >= 30 && state == Call.STATE_SIMULATED_RINGING
    val active get() = state == Call.STATE_ACTIVE
    val holding get() = state == Call.STATE_HOLDING
    val status get() = when {
        ringing -> "来电"
        active -> "通话中"
        holding -> "已保持"
        state == Call.STATE_SELECT_PHONE_ACCOUNT -> "选择通话线路"
        state == Call.STATE_DISCONNECTING -> "正在挂断"
        state == Call.STATE_DIALING -> "正在拨号"
        else -> "正在连接"
    }
}

internal data class KeecoAudioDevice(val id: String, val label: String, val speaker: Boolean, val selected: Boolean)

/** All Telecom objects remain on the main thread. A stale notification can only target its original call. */
class KeecoInCallService : InCallService() {
    companion object {
        private var bound = WeakReference<KeecoInCallService>(null)
        internal fun current() = bound.get()?.takeIf { KeecoCommunicationRoles.phoneHeld(it) }
        internal fun line(app: Context, handle: PhoneAccountHandle?): String? = runCatching {
            handle?.let { app.getSystemService(TelecomManager::class.java).getPhoneAccount(it)?.label }
                ?.toString()?.takeIf { it.isNotBlank() }?.take(64)
        }.getOrNull()
    }

    private val tracked = linkedMapOf<String, Call>()
    private val alerts = mutableMapOf<String, Int>()
    private val main = Handler(Looper.getMainLooper())
    private var tone: Call? = null
    private val stop = Runnable { tone?.stopDtmfTone(); tone = null }
    private var endpoints = emptyList<CallEndpoint>()
    internal var listener: (() -> Unit)? = null
    internal var muted = false
        private set

    private val callback = object : Call.Callback() {
        override fun onStateChanged(call: Call, state: Int) = refresh()
        override fun onDetailsChanged(call: Call, details: Call.Details) = refresh()
        override fun onParentChanged(call: Call, parent: Call?) = refresh()
        override fun onChildrenChanged(call: Call, children: List<Call>) = refresh()
        override fun onCallDestroyed(call: Call) = remove(call)
    }

    override fun onCallAdded(call: Call) {
        if (tracked.containsValue(call)) return
        val token = UUID.randomUUID().toString()
        tracked[token] = call
        bound = WeakReference(this)
        call.registerCallback(callback, main)
        refresh()
        val row = rows().find { it.token == token } ?: return
        if (!row.ringing || token !in alerts) present(token)
    }

    override fun onCallRemoved(call: Call) = remove(call)

    private fun remove(call: Call) {
        val token = tracked.entries.firstOrNull { it.value === call }?.key ?: return
        if (tone === call) stopTone()
        call.unregisterCallback(callback)
        tracked.remove(token)
        refresh()
    }

    override fun onDestroy() {
        stopTone()
        tracked.values.forEach { it.unregisterCallback(callback) }
        tracked.clear()
        refresh()
        listener = null
        if (bound.get() === this) bound.clear()
        super.onDestroy()
    }

    override fun onBringToForeground(showDialpad: Boolean) {
        rows().firstOrNull()?.let { present(it.token, showDialpad) }
    }

    internal fun present(token: String, keypad: Boolean = false) {
        if (current() !== this || token !in tracked) return
        runCatching { startActivity(KeecoCallAlerts.screen(this, token, if (keypad) "keypad" else "show")) }
    }

    private fun refresh() {
        val rows = rows()
        alerts.keys.toList().filter { id -> rows.none { it.token == id } }.forEach {
            KeecoCallAlerts.clear(this, it)
            alerts.remove(it)
        }
        rows.forEach { row ->
            if (alerts[row.token] != row.state && KeecoCallAlerts.show(this, row)) alerts[row.token] = row.state
        }
        listener?.invoke()
    }

    private fun Call.phase() = if (Build.VERSION.SDK_INT >= 31) details.state else state

    private fun accounts(call: Call): Map<PhoneAccountHandle, String> {
        val extras = call.details.extras ?: return emptyMap()
        if (Build.VERSION.SDK_INT < 29) return emptyMap()
        val available = BundleCompat.getParcelableArrayList(extras, Call.EXTRA_SUGGESTED_PHONE_ACCOUNTS,
            PhoneAccountSuggestion::class.java)?.map { it.phoneAccountHandle } ?: return emptyMap()
        return available.mapIndexed { index, handle ->
            handle to (line(this, handle) ?: "线路 " + (index + 1))
        }.toMap()
    }

    internal fun rows(): List<KeecoPhoneCall> {
        if (current() !== this) return emptyList()
        return tracked.mapNotNull { (token, call) ->
            val state = call.phase()
            if (state == Call.STATE_DISCONNECTED || call.parent != null) return@mapNotNull null
            val details = call.details
            val number = if (details.handlePresentation == TelecomManager.PRESENTATION_ALLOWED &&
                details.handle?.scheme == "tel") KeecoPhonePolicy.external(details.handle?.schemeSpecificPart) else ""
            val hidden = if (details.hasProperty(Call.Details.PROPERTY_CONFERENCE)) "多人通话" else "未知号码"
            KeecoPhoneCall(token, state, number.ifBlank { hidden },
                line(this, details.accountHandle) ?: "移动网络", details.connectTimeMillis,
                details.can(Call.Details.CAPABILITY_HOLD),
                if (state == Call.STATE_SELECT_PHONE_ACCOUNT) accounts(call) else emptyMap())
        }.sortedBy { when {
            it.ringing -> 0
            it.state == Call.STATE_SELECT_PHONE_ACCOUNT -> 1
            it.active -> 2
            it.holding -> 4
            else -> 3
        } }
    }

    internal fun control(token: String, command: String): Boolean {
        val call = tracked[token] ?: return false
        val row = rows().singleOrNull { it.token == token } ?: return false
        return runCatching {
            when {
                command == "answer" && row.ringing -> call.answer(VideoProfile.STATE_AUDIO_ONLY)
                command == "reject" && row.ringing -> call.reject(false, null)
                command == "end" && !row.ringing -> call.disconnect()
                command == "hold" && row.active && row.canHold -> call.hold()
                command == "resume" && row.holding && row.canHold -> call.unhold()
                command == "mute" && row.active -> setMuted(!muted)
                else -> return false
            }
            true
        }.getOrDefault(false)
    }

    internal fun select(token: String, account: PhoneAccountHandle): Boolean {
        val call = tracked[token] ?: return false
        if (current() !== this || call.phase() != Call.STATE_SELECT_PHONE_ACCOUNT || account !in accounts(call)) return false
        call.phoneAccountSelected(account, false)
        return true
    }

    internal fun sendTone(token: String, key: Char) {
        val call = tracked[token] ?: return
        if (current() !== this || call.phase() != Call.STATE_ACTIVE || !KeecoPhonePolicy.key(key)) return
        stopTone()
        tone = call
        call.playDtmfTone(key)
        main.postDelayed(stop, 150L)
    }

    internal fun stopTone() {
        main.removeCallbacks(stop)
        stop.run()
    }

    override fun onCanAddCallChanged(canAddCall: Boolean) { listener?.invoke() }
    @Deprecated("Android 10–13 use the combined call audio callback.")
    override fun onCallAudioStateChanged(audioState: CallAudioState) {
        if (Build.VERSION.SDK_INT < 34) {
            muted = audioState.isMuted
            listener?.invoke()
        }
    }
    override fun onMuteStateChanged(isMuted: Boolean) {
        muted = isMuted
        listener?.invoke()
    }
    override fun onCallEndpointChanged(callEndpoint: CallEndpoint) { listener?.invoke() }
    override fun onAvailableCallEndpointsChanged(availableEndpoints: List<CallEndpoint>) {
        endpoints = availableEndpoints
        listener?.invoke()
    }

    internal fun devices(): List<KeecoAudioDevice> {
        if (current() !== this) return emptyList()
        if (Build.VERSION.SDK_INT >= 34) return endpoints.map {
            KeecoAudioDevice(it.identifier.toString(), when (it.endpointType) {
                CallEndpoint.TYPE_SPEAKER -> "扬声器"
                CallEndpoint.TYPE_EARPIECE -> "听筒"
                CallEndpoint.TYPE_WIRED_HEADSET -> "有线耳机"
                else -> it.endpointName.toString().take(48)
            }, it.endpointType == CallEndpoint.TYPE_SPEAKER, it.identifier == currentCallEndpoint?.identifier)
        }
        val audio = callAudioState ?: return emptyList()
        return listOf(CallAudioState.ROUTE_EARPIECE to "听筒", CallAudioState.ROUTE_WIRED_HEADSET to "有线耳机",
            CallAudioState.ROUTE_SPEAKER to "扬声器", CallAudioState.ROUTE_BLUETOOTH to "蓝牙")
            .filter { audio.supportedRouteMask and it.first != 0 }
            .map { (route, name) -> KeecoAudioDevice(route.toString(), name, route == CallAudioState.ROUTE_SPEAKER,
                route == audio.route) }
    }

    internal fun route(token: String, id: String) {
        if (rows().none { it.token == token && it.active } || devices().none { it.id == id }) return
        if (Build.VERSION.SDK_INT >= 34) switchEndpoint(id)
        else setAudioRoute(id.toInt())
    }

    @RequiresApi(34)
    private fun switchEndpoint(id: String) {
        val target = endpoints.singleOrNull { it.identifier.toString() == id } ?: return
        requestCallEndpointChange(target, mainExecutor, object : OutcomeReceiver<Void?, CallEndpointException> {
            override fun onResult(result: Void?) = Unit
            override fun onError(error: CallEndpointException) {
                Toast.makeText(applicationContext, "无法切换音频设备", Toast.LENGTH_SHORT).show()
            }
        })
    }
}
