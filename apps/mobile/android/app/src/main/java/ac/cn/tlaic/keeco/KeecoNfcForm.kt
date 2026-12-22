package ac.cn.tlaic.keeco

import android.content.res.Configuration
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.core.widget.doAfterTextChanged
import kotlin.math.roundToInt

internal class KeecoNfcForm(private val task: KeecoSystemTask) {
    private val host = task.host
    private val dark = host.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val ink = if (dark) 0xfff4f5f7.toInt() else 0xff15181e.toInt()
    private fun dp(value: Int) = (value * host.resources.displayMetrics.density).roundToInt()
    private fun option(label: String) = RadioButton(host).apply {
        id = View.generateViewId()
        text = label
        textSize = 16f
        minHeight = dp(48)
        setTextColor(ink)
        filterTouchesWhenObscured = true
    }

    fun show(submit: (String, String) -> Unit) {
        val sheet = KeecoActionSheet(host, task.action, "检测标签")
        val text = option("普通文字")
        val url = option("HTTPS 链接")
        val options = RadioGroup(host).apply {
            orientation = if (resources.configuration.fontScale > 1.2f || resources.configuration.screenWidthDp < 360)
                LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
            addView(text)
            addView(url)
            check(text.id)
        }
        val field = EditText(host).apply {
            id = View.generateViewId()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or
                InputType.TYPE_TEXT_FLAG_MULTI_LINE
            imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_EXTRACT_UI or
                (if (Build.VERSION.SDK_INT >= 26) EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING else 0)
            isSaveEnabled = false
            filterTouchesWhenObscured = true
            minLines = 2
            maxLines = 5
            hint = "输入普通文字"
            textSize = 16f
            setTextColor(ink)
            setHintTextColor(if (dark) 0xffc1c7d3.toInt() else 0xff5a616e.toInt())
            setPadding(dp(12), dp(10), dp(12), dp(10))
            background = GradientDrawable().apply {
                setColor(if (dark) 0xff2b303a.toInt() else 0xfff4f7fc.toInt())
                cornerRadius = dp(10).toFloat()
            }
        }
        val error = TextView(host).apply {
            textSize = 14f
            setTextColor(if (dark) 0xffffb4a9.toInt() else 0xffaa2233.toInt())
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val panel = LinearLayout(host).apply {
            orientation = LinearLayout.VERTICAL
            isSaveFromParentEnabled = false
            if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            if (Build.VERSION.SDK_INT >= 30) importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
            addView(options)
            addView(TextView(host).apply {
                labelFor = field.id
                this.text = "标签内容"
                textSize = 15f
                setTextColor(ink)
                setPadding(0, dp(6), 0, dp(6))
            })
            addView(field)
            addView(error)
        }
        fun kind() = if (url.isChecked) "url" else "text"
        sheet.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        task.dispose {
            field.text.clear()
            sheet.dismiss()
        }
        sheet.present("写入 NFC 标签", "写入后，靠近标签的人都可能读到内容。请勿写入密码、验证码等敏感信息。链接不会自动打开。",
            panel, false, { task.finish("cancelled") }) {
            task.guard {
                val value = field.text.toString()
                field.text.clear()
                submit(kind(), value)
            }
        }
        val button = checkNotNull(sheet.findViewById<Button>(android.R.id.button1))
        fun validate() {
            field.hint = if (url.isChecked) "https://example.com" else "输入普通文字"
            val value = field.text.toString()
            val valid = KeecoNfcTag.valid(kind(), value)
            error.text = when {
                valid || value.isEmpty() -> ""
                value.length > 2000 || value.toByteArray().size > 2000 -> "最多 2000 个 UTF-8 字节。"
                url.isChecked -> "请输入 HTTPS 域名链接，不含账号、密码、参数或片段。"
                value.trimStart().startsWith("http", true) -> "如需写入网址，请选择 HTTPS 链接。"
                else -> "请输入普通文字，不含隐藏字符。"
            }
            error.visibility = if (error.text.isEmpty()) View.GONE else View.VISIBLE
            button.isEnabled = valid
            button.alpha = if (valid) 1f else 0.5f
        }
        options.setOnCheckedChangeListener { _, _ -> validate() }
        field.doAfterTextChanged { validate() }
        validate()
    }
}
