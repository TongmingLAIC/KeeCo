package ac.cn.tlaic.keeco

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.text.InputFilter
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.text.DateFormat
import java.util.Date
import kotlin.math.roundToInt

internal class KeecoMessagingViews(private val host: Context) {
    private val dark = host.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    val page = if (dark) 0xff10131a.toInt() else 0xfff4f7fd.toInt()
    val card = if (dark) 0xff1c212c.toInt() else Color.WHITE
    val ink = if (dark) 0xfff4f6fa.toInt() else 0xff101b36.toInt()
    val muted = if (dark) 0xffb7c2dc.toInt() else 0xff535f79.toInt()
    val accent = if (dark) 0xffadc9ff.toInt() else 0xff244fd5.toInt()
    val blue = 0xff2854db.toInt()
    fun dp(value: Int) = (value * host.resources.displayMetrics.density).roundToInt()
    fun row() = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
    fun column() = LinearLayout(host).apply { orientation = LinearLayout.VERTICAL }
    fun rounded(fill: Int, radius: Int = 20) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(radius).toFloat()
    }

    fun label(value: String, size: Int = 16, color: Int = ink, bold: Boolean = false) = TextView(host).apply {
        text = value
        textSize = size.toFloat()
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
        setLineSpacing(dp(2).toFloat(), 1f)
    }

    fun button(value: String, filled: Boolean = false, click: () -> Unit) =
        label(value, 16, if (filled) Color.WHITE else accent, true).apply {
            gravity = Gravity.CENTER
            minHeight = dp(48)
            minWidth = dp(48)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = RippleDrawable(ColorStateList.valueOf(0x243366ff),
                rounded(if (filled) blue else Color.TRANSPARENT, 26), rounded(Color.WHITE, 26))
            isFocusable = true
            filterTouchesWhenObscured = true
            setOnClickListener { click() }
        }

    fun input(value: String, hintText: String, recipient: Boolean = false) = EditText(host).apply {
        hint = hintText
        setHintTextColor(muted)
        setTextColor(ink)
        textSize = 16f
        inputType = if (recipient) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        if (android.os.Build.VERSION.SDK_INT >= 26) imeOptions = android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        isSaveEnabled = false
        filters = arrayOf(InputFilter.LengthFilter(if (recipient) KeecoMessageDraft.MAX_TO else KeecoMessageDraft.MAX_TEXT))
        setText(value)
        setSelection(text.length)
        setPadding(dp(14), dp(12), dp(14), dp(12))
        minHeight = dp(50)
        maxLines = if (recipient) 2 else 5
        background = rounded(card, 16)
    }

    fun item(message: KeecoMessage, open: () -> Unit) = row().apply {
        setPadding(dp(14), dp(16), dp(14), dp(16))
        val icon = ImageView(host).apply {
            background = rounded(if (dark) 0xff293750.toInt() else 0xffeaf0ff.toInt(), 24)
            setImageResource(R.drawable.keeco_message)
            setColorFilter(accent)
            setPadding(dp(10), dp(10), dp(10), dp(10))
        }
        addView(icon, dp(44), dp(44))
        addView(column().apply {
            setPadding(dp(12), 0, 0, 0)
            addView(row().apply {
                addView(label(message.address.ifBlank { "未知发件人" }, 16, ink, true).apply {
                    maxLines = 2
                    ellipsize = TextUtils.TruncateAt.END
                }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                val time = if (android.text.format.DateUtils.isToday(message.whenMs))
                    android.text.format.DateFormat.getTimeFormat(host).format(Date(message.whenMs))
                else DateFormat.getDateInstance(DateFormat.SHORT).format(Date(message.whenMs))
                addView(label(time, 12, muted))
            })
            addView(row().apply {
                val summary = if (message.draft) "草稿 · " + message.body else message.body
                addView(label(summary, 14, muted).apply {
                    setSingleLine()
                    ellipsize = TextUtils.TruncateAt.END
                    setPadding(0, dp(5), dp(5), 0)
                }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                if (message.unread) addView(View(host).apply {
                    contentDescription = "未读"
                    background = rounded(blue)
                }, dp(9), dp(9))
            })
        }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        background = RippleDrawable(ColorStateList.valueOf(0x203366ff), rounded(card), rounded(Color.WHITE))
        isFocusable = true
        setOnClickListener { open() }
    }

    fun bubble(message: KeecoMessage, download: () -> Unit, edit: () -> Unit) = column().apply {
        val left = message.incoming || message.draft
        gravity = if (left) Gravity.START else Gravity.END
        val text = label(message.body, 16, if (left) ink else Color.WHITE).apply {
            setPadding(dp(16), dp(12), dp(16), dp(12))
            background = rounded(if (left) card else blue, 19)
            maxWidth = (host.resources.displayMetrics.widthPixels * 0.78f).roundToInt()
        }
        addView(text, WRAP_CONTENT, WRAP_CONTENT)
        if (message.download) addView(button("接收彩信") { download() }, WRAP_CONTENT, WRAP_CONTENT)
        if (message.draft) addView(button("编辑草稿") { edit() }, WRAP_CONTENT, WRAP_CONTENT)
        val time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(message.whenMs))
        addView(label(time + " · " + message.label, 12, muted).apply {
            setPadding(dp(4), dp(5), dp(4), dp(4))
        }, WRAP_CONTENT, WRAP_CONTENT)
    }

    fun LinearLayout.add(view: View, margin: Int = 0) {
        addView(view, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(margin) })
    }
}
