package ac.cn.tlaic.keeco

import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.telecom.Call
import android.view.WindowManager
import android.widget.Chronometer
import android.widget.LinearLayout
import android.widget.Toast

class KeecoActiveCallActivity : KeecoPhoneSurface() {
    private var selected = ""
    private var keypad = false
    private var locked = true
    private var picker: AlertDialog? = null
    private val service get() = KeecoInCallService.current()
    private val main = Handler(Looper.getMainLooper())
    private val changed = { render() }
    private val verify = object : Runnable {
        override fun run() {
            if (service == null || locked != isLocked()) render()
            if (!isFinishing) main.postDelayed(this, 450L)
        }
    }

    private fun isLocked() = getSystemService(KeyguardManager::class.java).isKeyguardLocked

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
        if (!isFinishing) render()
    }

    private fun receive(intent: Intent) {
        val token = intent.data?.schemeSpecificPart
        if (token == null || service?.rows()?.none { it.token == token } != false) return finish()
        selected = token
        keypad = intent.action == "keypad"
        if (intent.action == "answer") service?.control(token, "answer")
        setIntent(KeecoCallAlerts.screen(this, token))
    }

    override fun onStart() {
        super.onStart()
        if (isFinishing) return
        service?.listener = changed
        render()
        main.post(verify)
    }

    override fun onStop() {
        main.removeCallbacks(verify)
        if (service?.listener === changed) service?.listener = null
        service?.stopTone()
        picker?.dismiss()
        super.onStop()
    }

    private fun controlCall(call: KeecoPhoneCall, command: String) {
        if (service?.control(call.token, command) != true)
            Toast.makeText(this, "通话状态已变化", Toast.LENGTH_SHORT).show()
    }

    private fun render() {
        picker?.dismiss()
        body.removeAllViews()
        val service = service ?: return finish()
        val rows = service.rows()
        val call = rows.firstOrNull { it.token == selected } ?: rows.firstOrNull() ?: return finish()
        if (selected != call.token || !call.active) keypad = false
        selected = call.token
        locked = isLocked()
        fun visible(item: KeecoPhoneCall) = if (locked) "来电号码已隐藏" else item.number
        val incoming = call.ringing
        if (incoming) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        gap(8, .6f)
        body.addView(label(call.status, 16, subtle))
        if (!keypad) {
            gap(14, .45f)
            val d = if (compact || rows.size > 1) 74 else 96
            body.addView(portrait(), d.by(d))
            gap(15, .35f)
        }
        body.addView(number(visible(call)), (-1).by(56))
        if (call.active && call.connected > 0L) {
            val timer = Chronometer(this).apply {
                gravity = android.view.Gravity.CENTER
                textSize = 18f
                setTextColor(blue)
                base = SystemClock.elapsedRealtime() - (System.currentTimeMillis() - call.connected).coerceAtLeast(0L)
                start()
            }
            body.addView(timer)
        } else body.addView(label(if (locked) "解锁后查看" else call.line, 16, subtle))
        for (other in rows.filter { it.token != selected }) {
            body.addView(textButton("切换 · " + other.status + " · " + visible(other)) {
                selected = other.token
                keypad = false
                render()
            })
        }
        when {
            incoming -> {
                gap(32, 4f)
                val buttons = row()
                buttons.addView(control("拒接", "end", red, large = true) { controlCall(call, "reject") }, 0.by(-2, 1f))
                buttons.addView(control("接听", "answer", green, large = true) { controlCall(call, "answer") }, 0.by(-2, 1f))
                body.addView(buttons, (-1).by(-2))
                gap(16, 1.2f)
            }
            else -> {
                gap(12, .65f)
                when {
                    call.state == Call.STATE_SELECT_PHONE_ACCOUNT -> {
                        if (call.accounts.isEmpty()) body.addView(label("当前没有可选线路，请挂断后检查 SIM 卡", 15, subtle))
                        call.accounts.entries.forEachIndexed { index, (handle, line) ->
                            body.addView(textButton(if (locked) "线路 " + (index + 1) else line) {
                                service.select(call.token, handle)
                            })
                        }
                    }
                    call.active && keypad -> {
                        keypad(true) { service.sendTone(call.token, it) }
                        body.addView(textButton("收起拨号盘") { keypad = false; render() })
                    }
                    call.active -> controls(service, call)
                    call.holding && call.canHold -> body.addView(control("恢复", "resume") { controlCall(call, "resume") })
                }
                gap(18, 1.35f)
                body.addView(control("挂断", "end", red, large = true) { controlCall(call, "end") })
                gap(12, .7f)
            }
        }
    }

    private fun controls(service: KeecoInCallService, call: KeecoPhoneCall) {
        val primary = row()
        val secondary = row()
        val devices = service.devices()
        fun LinearLayout.action(name: String, image: String, selected: Boolean = false, handler: () -> Unit) =
            addView(control(name, image, selected = selected, action = handler), 0.by(-2, 1f))
        primary.action(if (service.muted) "取消静音" else "静音", "mute", service.muted) { controlCall(call, "mute") }
        primary.action("拨号键盘", "keypad") { keypad = true; render() }
        val speaker = devices.firstOrNull { it.speaker }
        val target = if (speaker?.selected == true) devices.firstOrNull { !it.speaker } else speaker
        if (speaker != null && target != null) primary.action("扬声器", "speaker", speaker.selected) {
            service.route(call.token, target.id)
        }
        if (call.canHold) secondary.action("保持", "hold") { controlCall(call, "hold") }
        if (!locked && service.canAddCall()) secondary.action("添加通话", "add") {
            if (!isLocked() && service.canAddCall())
                startActivity(Intent(this, KeecoPhoneActivity::class.java).setAction(Intent.ACTION_DIAL))
        }
        if (devices.size > 1) secondary.action("音频设备", "audio") {
            val names = devices.mapIndexed { i, device -> if (isLocked()) "设备 " + (i + 1) else device.label }
            picker = AlertDialog.Builder(this).setTitle("音频设备")
                .setSingleChoiceItems(names.toTypedArray(), devices.indexOfFirst { it.selected }) { dialog, i ->
                    dialog.dismiss()
                    service.route(call.token, devices[i].id)
                }.setNegativeButton("取消", null).create().apply {
                    window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                    show()
                }
        }
        body.addView(primary, (-1).by(-2))
        if (secondary.childCount > 0) {
            gap(20)
            body.addView(secondary, (-1).by(-2))
        }
    }
}
