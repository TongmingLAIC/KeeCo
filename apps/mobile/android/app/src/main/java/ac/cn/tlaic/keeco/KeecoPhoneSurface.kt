package ac.cn.tlaic.keeco

import android.app.Activity
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.graphics.toColorInt
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.widget.TextViewCompat
import kotlin.math.roundToInt

/** The same native controls are available even when the account-backed WebView is not running. */
abstract class KeecoPhoneSurface : Activity() {
    private val night get() = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val backgroundTone get() = (if (night) "#0C1323" else "#F6F9FE").toColorInt()
    private val surface get() = (if (night) "#1C2B43" else "#FFFFFF").toColorInt()
    protected val ink get() = (if (night) "#F3F6FE" else "#0D1C37").toColorInt()
    protected val subtle get() = (if (night) "#BAC8E8" else "#456088").toColorInt()
    protected val blue get() = (if (night) "#9FBFFF" else "#184CEB").toColorInt()
    private val avatar get() = (if (night) "#1E365E" else "#E9F1FF").toColorInt()
    protected val green = "#007E68".toColorInt()
    protected val red = "#C53146".toColorInt()
    protected lateinit var body: LinearLayout
    private lateinit var scroll: ScrollView
    protected val compact get() = resources.configuration.screenHeightDp < 700 || resources.configuration.screenWidthDp < 350
    protected fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
    protected fun Int.by(height: Int, weight: Float = 0f) =
        LinearLayout.LayoutParams(if (this > 0) dp(this) else this, if (height > 0) dp(height) else height, weight)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !night
            isAppearanceLightNavigationBars = !night
        }
        body = column()
        scroll = ScrollView(this).apply {
            if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            if (Build.VERSION.SDK_INT >= 30) importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
            isFillViewport = true
            isVerticalScrollBarEnabled = false
            isSaveEnabled = false
            setBackgroundColor(backgroundTone)
            addView(body, FrameLayout.LayoutParams(-1, -2))
            ViewCompat.setOnApplyWindowInsetsListener(this) { view, insets ->
                val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                view.setPadding(safe.left + dp(12), safe.top, safe.right + dp(12), safe.bottom + dp(10))
                insets
            }
        }
        setContentView(scroll)
    }

    protected fun column() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
    }
    protected fun row() = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER
    }
    protected fun gap(height: Int, weight: Float = 0f) = body.addView(View(this), 1.by(height, weight))
    protected fun label(value: String, size: Int = 16, color: Int = ink, bold: Boolean = false) =
        TextView(this).apply {
            gravity = Gravity.CENTER
            text = value
            textSize = size.toFloat()
            setTextColor(color)
            if (bold) setTypeface(typeface, Typeface.BOLD)
        }

    protected fun number(value: String) = label(value, 34, bold = true).apply {
        textDirection = View.TEXT_DIRECTION_LTR
        maxLines = 2
        TextViewCompat.setAutoSizeTextTypeUniformWithConfiguration(this, 16, 34, 1, TypedValue.COMPLEX_UNIT_SP)
    }

    protected fun textButton(value: String, action: () -> Unit) = Button(this).apply {
        text = value
        contentDescription = value
        isAllCaps = false
        textSize = 16f
        setTextColor(blue)
        background = null
        minHeight = dp(48)
        filterTouchesWhenObscured = true
        setOnClickListener { action() }
    }

    private fun circle(tint: Int) = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(tint)
    }

    private fun View.interact(description: String, fill: Int, action: () -> Unit) {
        contentDescription = description
        background = RippleDrawable(android.content.res.ColorStateList.valueOf(0x363D72F2),
            circle(fill), circle(Color.WHITE))
        filterTouchesWhenObscured = true
        isFocusable = true
        setOnClickListener { action() }
    }

    protected fun icon(kind: String, description: String, fill: Int = Color.TRANSPARENT,
                       color: Int = ink, size: Int = 24, action: () -> Unit) =
        ImageButton(this).apply {
            interact(description, fill, action)
            setImageDrawable(KeecoPhoneIcon(kind, color, dp(size)))
            scaleType = ImageView.ScaleType.CENTER
            setPadding(0, 0, 0, 0)
        }

    protected fun portrait() = ImageView(this).apply {
        background = circle(avatar)
        setImageDrawable(KeecoPhoneIcon("person", blue, dp(44)))
        scaleType = ImageView.ScaleType.CENTER
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    protected fun control(name: String, kind: String, fill: Int? = null, selected: Boolean = false,
                          large: Boolean = false, action: () -> Unit) = column().apply {
        val size = if (large) 74 else if (compact) 52 else 60
        val highlighted = fill != null || selected
        val button = icon(kind, name, fill ?: if (selected) Color.rgb(27, 75, 216) else surface,
            if (highlighted) Color.WHITE else ink, if (large) 29 else 24, action)
        button.isSelected = selected
        addView(button, size.by(size))
        val title = label(name, 14, bold = true)
        title.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        addView(title, (-1).by(-2).apply { topMargin = dp(6) })
    }

    protected fun keypad(inCall: Boolean = false, input: (Char) -> Unit) {
        val letters = listOf("", "ABC", "DEF", "GHI", "JKL", "MNO", "PQRS", "TUV", "WXYZ", "", "+", "")
        val diameter = if (inCall || compact) 58 else 72
        val width = minOf(334, resources.configuration.screenWidthDp - 24)
        "123456789*0#".chunked(3).forEachIndexed { r, keys ->
            val line = row()
            keys.forEachIndexed { c, key ->
                val secondary = letters[3 * r + c].takeUnless { inCall && key == '0' }.orEmpty()
                val group = column().apply {
                    gravity = Gravity.CENTER
                    interact(if (secondary.isEmpty()) "$key" else "$key $secondary", surface) { input(key) }
                    if (!inCall && key == '0') setOnLongClickListener { input('+'); true }
                    addView(label(key.toString(), if (compact || inCall) 23 else 28))
                    if (secondary.isNotEmpty()) addView(label(secondary, 10, subtle, bold = true))
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
                }
                val cell = column()
                cell.addView(group, diameter.by(diameter))
                line.addView(cell, 0.by(-2, 1f))
            }
            body.addView(line, width.by(-2).apply { topMargin = dp(if (r == 0) 0 else if (compact) 8 else 12) })
        }
    }
}
