package ac.cn.tlaic.keeco

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.telecom.Call
import android.telecom.CallScreeningService
import android.telecom.PhoneAccount
import android.telecom.TelecomManager
import java.util.concurrent.atomic.AtomicBoolean

class KeecoCallScreeningService : CallScreeningService() {
    private val main = Handler(Looper.getMainLooper())

    override fun onScreenCall(details: Call.Details) {
        if (Build.VERSION.SDK_INT < 29 || details.callDirection != Call.Details.DIRECTION_INCOMING) return
        val answered = AtomicBoolean()
        val deadline = SystemClock.elapsedRealtime() + 1500L
        fun respond(decision: String?): Boolean {
            if (!answered.compareAndSet(false, true)) return false
            val active = decision?.takeIf { SystemClock.elapsedRealtime() < deadline }
            val response = CallResponse.Builder().setDisallowCall(active == "reject")
                .setRejectCall(active == "reject").setSilenceCall(active == "silence")
                .setSkipCallLog(false).setSkipNotification(false).build()
            return runCatching { respondToCall(details, response); active != null }.getOrDefault(false)
        }
        val handle = details.handle
        if (handle == null || handle.scheme != PhoneAccount.SCHEME_TEL ||
            details.handlePresentation != TelecomManager.PRESENTATION_ALLOWED ||
            details.hasProperty(Call.Details.PROPERTY_EMERGENCY_CALLBACK_MODE) ||
            details.hasProperty(Call.Details.PROPERTY_NETWORK_IDENTIFIED_EMERGENCY_CALL)) {
            respond(null)
            return
        }
        // Do not make the incoming ring wait for a locked, busy or unavailable local keyring.
        val fallback = Runnable { respond(null) }
        main.postDelayed(fallback, 1500L)
        Thread {
            try {
                KeecoCallScreening.screen(applicationContext, handle.schemeSpecificPart, ::respond)
            } catch (_: Exception) {
                // An unverifiable rule, role or lease can never silence or reject a call.
            } finally {
                respond(null)
                main.removeCallbacks(fallback)
            }
        }.start()
    }
}
