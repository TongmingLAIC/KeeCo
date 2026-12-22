package ac.cn.tlaic.keeco

import android.Manifest
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.telecom.TelecomManager
import android.view.KeyEvent
import android.widget.TextView
import android.widget.Toast

class KeecoPhoneActivity : KeecoPhoneSurface() {
    private var dial = ""
    private lateinit var display: TextView
    private var submitted = false
    private var requestedCall = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.action != Intent.ACTION_DIAL) return finish()
        val data = intent.data
        if (data?.scheme == "tel" && data.fragment == null && data.isOpaque)
            dial = KeecoPhonePolicy.external(data.schemeSpecificPart)
    }

    override fun onResume() {
        super.onResume()
        if (isFinishing) return
        if (!KeecoCommunicationRoles.phoneHeld(this)) {
            Toast.makeText(this, "请先在系统中选择默认电话应用", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        render()
    }

    private fun render() {
        body.removeAllViews()
        val service = KeecoInCallService.current()
        val current = service?.rows()?.firstOrNull()
        val header = row()
        header.addView(icon("back", "返回") { finish() }, 48.by(48))
        val title = label("电话", 18, bold = true)
        title.gravity = android.view.Gravity.CENTER_VERTICAL
        header.addView(title, 0.by(-2, 1f))
        if (current != null) header.addView(textButton("返回通话") { service.present(current.token) })
        body.addView(header, (-1).by(54))
        gap(8, 1.6f)
        display = number(dial)
        body.addView(display, (-1).by(60))
        body.addView(label("使用系统默认线路", 14, subtle))
        gap(20, 1f)
        keypad { key -> type(key) }
        gap(18, 1f)
        val actions = row()
        actions.addView(android.view.View(this), 0.by(1, 1f))
        actions.addView(icon("answer", "拨打", green, Color.WHITE, 29) { place() }, 72.by(72))
        val erase = icon("erase", "删除") { removeDigit() }
        erase.setOnLongClickListener { dial = ""; display.text = dial; true }
        actions.addView(erase, 0.by(60, 1f))
        body.addView(actions, minOf(334, resources.configuration.screenWidthDp - 24).by(-2))
        gap(12, .6f)
        body.addView(label("确认号码后拨打，可能产生通话费用", 13, subtle))
        if (current == null) {
            if (checkSelfPermission(Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED)
                body.addView(textButton("允许拨打电话") { requestCalls() })
            if (!KeecoCallAlerts.notificationsEnabled(this))
                body.addView(textButton("开启来电通知") { requestNotifications() })
            else if (Build.VERSION.SDK_INT >= 34 && !KeecoCallAlerts.fullScreenAllowed(this))
                body.addView(textButton("允许锁屏全屏来电") {
                    settings(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.fromParts("package", packageName, null)))
                })
        }
        gap(4, .3f)
    }

    private fun settings(intent: Intent) {
        val target = packageManager.resolveActivity(intent, PackageManager.MATCH_SYSTEM_ONLY or PackageManager.MATCH_DEFAULT_ONLY)
        if (target == null) Toast.makeText(this, "请在系统设置中查看权限", Toast.LENGTH_SHORT).show()
        else startActivity(intent.setClassName(target.activityInfo.packageName, target.activityInfo.name))
    }

    private fun requestCalls() {
        if (requestedCall && !shouldShowRequestPermissionRationale(Manifest.permission.CALL_PHONE))
            settings(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        else {
            requestedCall = true
            requestPermissions(arrayOf(Manifest.permission.CALL_PHONE), 1)
        }
    }

    private fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 2)
        else if (Build.VERSION.SDK_INT >= 26) settings(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
    }

    private fun type(key: Char) {
        dial = KeecoPhonePolicy.append(dial, key)
        display.text = dial
    }

    private fun removeDigit() {
        dial = dial.dropLast(1)
        display.text = dial
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (::display.isInitialized) {
            val key = event.unicodeChar.toChar()
            when {
                keyCode == KeyEvent.KEYCODE_DEL -> removeDigit()
                KeecoPhonePolicy.key(key) || key == '+' -> type(key)
                else -> return super.onKeyDown(keyCode, event)
            }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    private fun place() {
        if (submitted || !hasWindowFocus() || !KeecoCommunicationRoles.phoneHeld(this) ||
            getSystemService(KeyguardManager::class.java).isDeviceLocked) return
        fun notice(value: String) = Toast.makeText(this, value, Toast.LENGTH_SHORT).show()
        if (!KeecoPhonePolicy.callable(dial)) return notice("请先输入完整号码")
        if (checkSelfPermission(Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            requestCalls()
            return
        }
        // Telecom routes emergencies to the preloaded dialer. Never auto-dial after permission changes.
        submitted = true
        try {
            getSystemService(TelecomManager::class.java).placeCall(Uri.fromParts("tel", dial, null), Bundle())
            finish()
        } catch (_: Exception) {
            submitted = false
            notice("未能交给系统电话，请检查线路与通话权限")
        }
    }
}
