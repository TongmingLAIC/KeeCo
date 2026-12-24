package ac.cn.tlaic.keeco

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.view.WindowManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlin.math.roundToInt

internal object KeecoAssistContext {
    private val identifier = Regex("[a-zA-Z][a-zA-Z0-9_]*(?:\\.[a-zA-Z][a-zA-Z0-9_]*)*")
    private val hidden = Regex("[\\p{Cf}\\p{Cc}&&[^\\r\\n\\t]]")

    fun options(packageName: String?, text: String?): List<Pair<String, String>> = buildList {
        if (packageName != null && packageName.length <= 255 && identifier.matches(packageName))
            add("附上应用标识" to packageName)
        if (text != null && text.length <= 2000 && text.isNotBlank() && !hidden.containsMatchIn(text))
            add("附上应用提供的文字" to text)
    }
}

/** ACTION_ASSIST may also come from another application. Never forward its intent or run any supplied action. */
class KeecoAssistantActivity : Activity() {
    private var sheet: KeecoActionSheet? = null
    private val leave: () -> Unit = { finish() }
    private val timeout = Runnable { finish() }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val source = intent
        intent = Intent()
        if (state != null || source.action != Intent.ACTION_ASSIST ||
            source.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return finish()
        val ticket = KeecoAssistant.preview(this, leave)
        if (ticket == null) {
            Toast.makeText(this, "请先登录 KeeCo、启用系统助手并确认默认助手设置。", Toast.LENGTH_SHORT).show()
            return finish()
        }

        val options = runCatching {
            val context = source.getBundleExtra(Intent.EXTRA_ASSIST_CONTEXT)
            KeecoAssistContext.options(source.getStringExtra(Intent.EXTRA_ASSIST_PACKAGE), context?.getString(Intent.EXTRA_TEXT))
        }.getOrDefault(emptyList())
        val panel = KeecoActionSheet(this, "assistant.take", "仅提问")
        sheet = panel
        val checks = mutableListOf<CheckBox>()
        fun chosen() = options.indices.filter { checks[it].isChecked }.joinToString("\n") { options[it].second }
        val dark = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        val color = if (dark) 0xfff4f5f7.toInt() else 0xff15181e.toInt()
        val preview = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun dp(i: Int) = (i * resources.displayMetrics.density).roundToInt()
        for ((label, value) in options) {
            val check = CheckBox(this).apply {
                text = label
                textSize = 16f
                minHeight = dp(48)
                setTextColor(color)
                buttonTintList = android.content.res.ColorStateList.valueOf(if (dark) 0xff8fafff.toInt() else 0xff3555e8.toInt())
                filterTouchesWhenObscured = true
                setOnCheckedChangeListener { button, checked ->
                    if (checked && chosen().length > 2000) {
                        button.isChecked = false
                        Toast.makeText(this@KeecoAssistantActivity, "合计超过 2,000 字，已保留原选择。请先取消一项。", Toast.LENGTH_LONG).show()
                        return@setOnCheckedChangeListener
                    }
                    panel.findViewById<Button>(android.R.id.button1)?.text = if (chosen().isBlank()) "仅提问" else "加入草稿"
                }
            }
            checks.add(check)
            preview.addView(check)
            preview.addView(TextView(this).apply {
                text = value
                textSize = 15f
                setPadding(dp(32), 0, dp(4), dp(8))
                setTextColor(color)
            })
        }
        val hint = if (options.isEmpty()) "当前应用未提供可选内容。你可以直接在 KeeCo 中提问。"
            else "只有选中的内容会加入本机草稿，请检查隐私信息。发送前仍可编辑。"
        panel.present("向 KeeCo 提问", hint, preview, false, leave) {
            if (!isFinishing && !isDestroyed &&
                KeecoAssistant.offer(this, ticket, leave, chosen().ifBlank { null })) {
                startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } else {
                Toast.makeText(this, "助手授权已失效，请重新打开 KeeCo。", Toast.LENGTH_SHORT).show()
            }
            finish()
        }
        panel.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        window.decorView.postDelayed(timeout, 120_000L)
    }

    override fun onStop() {
        window.decorView.removeCallbacks(timeout)
        KeecoAssistant.dismiss(leave)
        sheet?.dismiss()
        sheet = null
        if (!isFinishing) finish()
        super.onStop()
    }
}
