package ac.cn.tlaic.keeco

import android.content.res.Configuration
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.ArrayAdapter
import android.widget.Spinner
import androidx.appcompat.widget.SwitchCompat
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import kotlin.math.roundToInt

/** The WebView never receives the form, its draft values, or a serializable representation. */
@RequiresApi(30)
internal class KeecoWifiForm(private val task: KeecoSystemTask, wpa3: Boolean, canVerify: Boolean) {
    private val host = task.host
    private val sheet = KeecoActionSheet(host, task.action, "交给系统确认")
    private val dark = host.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val ink = if (dark) 0xfff4f5f7.toInt() else 0xff15181e.toInt()
    private val secondary = if (dark) 0xffc1c7d3.toInt() else 0xff5a616e.toInt()
    private val name = field(false, "网络名称（SSID）")
    private val passphrase = field(true, "密码")
    private val security = security(wpa3)
    private val verify = SwitchCompat(host).apply {
        id = View.generateViewId()
        contentDescription = "核对是否已连接此网络"
        isChecked = false
        isEnabled = canVerify
        setTextColor(if (isEnabled) ink else secondary)
        textSize = 15f
        filterTouchesWhenObscured = true
    }
    private val observer = object : DefaultLifecycleObserver {
        override fun onPause(owner: LifecycleOwner) {
            if (sheet.isShowing) task.finish("cancelled")
        }
    }

    private fun dp(n: Int) = (host.resources.displayMetrics.density * n).roundToInt()
    private fun label(value: String, hint: Boolean = false) = TextView(host).apply {
        text = value
        textSize = if (hint) 13f else 15f
        setTextColor(if (hint) secondary else ink)
        setPadding(0, dp(3), 0, dp(3))
    }

    private fun field(secret: Boolean, title: String) = EditText(host).apply {
        id = View.generateViewId()
        setSingleLine(true)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or
            (if (secret) InputType.TYPE_TEXT_VARIATION_PASSWORD else InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)
        imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_FLAG_NO_EXTRACT_UI or if (secret) EditorInfo.IME_ACTION_DONE else EditorInfo.IME_ACTION_NEXT
        hint = if (secret) "8–63 个 ASCII 字符" else "输入完整网络名称"
        background = GradientDrawable().apply {
            setColor(if (dark) 0xff2b303a.toInt() else 0xfff4f7fc.toInt())
            cornerRadius = dp(10).toFloat()
        }
        setPadding(dp(12), dp(8), dp(12), dp(8))
        contentDescription = title
        setTextColor(ink)
        setHintTextColor(secondary)
        textSize = 16f
        minimumHeight = dp(48)
        isSaveEnabled = false
        isSaveFromParentEnabled = false
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
        if (Build.VERSION.SDK_INT >= 34) {
            setAccessibilityDataSensitive(View.ACCESSIBILITY_DATA_SENSITIVE_YES)
        }
        filterTouchesWhenObscured = true
    }

    private fun security(wpa3: Boolean) = Spinner(host, Spinner.MODE_DIALOG).apply {
        id = View.generateViewId()
        val items = if (wpa3) listOf("WPA2 个人版", "WPA3 个人版") else listOf("WPA2 个人版")
        adapter = object : ArrayAdapter<String>(host, android.R.layout.simple_spinner_item, items) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View =
                (super.getView(position, convertView, parent) as TextView).apply {
                    gravity = Gravity.END or Gravity.CENTER_VERTICAL
                    textSize = 16f
                    setTextColor(ink)
                }
        }.also { it.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item) }
        prompt = "安全性"
        isEnabled = wpa3
        minimumHeight = dp(48)
        filterTouchesWhenObscured = true
    }

    private fun LinearLayout.row(title: String, control: View) {
        val stacked = resources.configuration.fontScale > 1.2f || resources.configuration.screenWidthDp < 340
        val full = ViewGroup.LayoutParams.MATCH_PARENT
        val auto = ViewGroup.LayoutParams.WRAP_CONTENT
        addView(LinearLayout(host).apply {
            orientation = if (stacked) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(9), 0, 0)
            val toggle = control === verify
            addView(label(title).apply { labelFor = control.id },
                LinearLayout.LayoutParams(if (stacked) full else if (toggle) 0 else dp(90), auto,
                    if (!stacked && toggle) 1f else 0f))
            addView(control, LinearLayout.LayoutParams(if (toggle) auto else if (stacked) full else 0, auto,
                if (!stacked && !toggle) 1f else 0f))
        }, full, auto)
    }

    private fun clear() {
        name.setText("")
        passphrase.setText("")
    }

    fun show(submit: (String, String, Boolean, Boolean) -> Unit) {
        val error = label("", hint = true).apply {
            setTextColor(if (dark) 0xffffb4a9.toInt() else 0xffaa2233.toInt())
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val panel = LinearLayout(host).apply {
            orientation = LinearLayout.VERTICAL
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
            row("网络名称", name)
            row("安全性", security)
            if (!security.isEnabled) addView(label("这台设备不支持 WPA3 个人版。", hint = true))
            row("密码", passphrase)
            addView(error)
            row("核对是否已连接此网络", verify)
            addView(label(if (verify.isEnabled) "只在本机比对当前 Wi-Fi 名称，需使用已允许的精确位置权限。"
                else "需开启定位并已有精确位置权限，才能核对网络名称。", hint = true))
        }
        sheet.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        task.dispose {
            host.lifecycle.removeObserver(observer)
            clear()
            sheet.dismiss()
        }
        sheet.present("添加 Wi-Fi 网络", "由 Android 确认保存，也可能更新同名网络。保存不代表已连接。KeeCo 不保存网络名称或密码。",
            panel, false, { task.finish("cancelled") }) {
            host.lifecycle.removeObserver(observer)
            task.guard {
                try {
                    require(KeecoWifiSetup.validName(name.text) && KeecoWifiSetup.validPassphrase(passphrase.text))
                    submit(name.text.toString(), passphrase.text.toString(), security.selectedItemPosition == 1, verify.isChecked)
                } finally { clear() }
            }
        }
        host.lifecycle.addObserver(observer)
        val button = sheet.findViewById<Button>(android.R.id.button1)
        fun validate() {
            val validName = KeecoWifiSetup.validName(name.text)
            val validPass = KeecoWifiSetup.validPassphrase(passphrase.text)
            error.text = when {
                !validName && name.text.isNotEmpty() -> "网络名称需为 1–32 个 UTF-8 字节，不含控制字符。"
                !validPass && passphrase.text.isNotEmpty() -> "请使用 8–63 个可打印 ASCII 字符，不能全为空格。"
                else -> ""
            }
            error.visibility = if (error.text.isEmpty()) View.GONE else View.VISIBLE
            button.isEnabled = validName && validPass
            button.alpha = if (button.isEnabled) 1f else 0.5f
        }
        name.doAfterTextChanged { validate() }
        passphrase.doAfterTextChanged { validate() }
        validate()
    }
}
