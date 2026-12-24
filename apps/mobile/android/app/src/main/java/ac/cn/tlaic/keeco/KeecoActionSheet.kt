package ac.cn.tlaic.keeco

import android.app.Dialog
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import androidx.core.graphics.drawable.toDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.Window
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.widget.TextViewCompat
import kotlin.math.roundToInt

internal class KeecoActionSheet(
    private val host: android.app.Activity,
    private val action: String,
    private val primaryLabel: String? = null
) : Dialog(host) {
    private val config = host.resources.configuration
    private val dark = config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val heading = if (dark) 0xfff4f5f7.toInt() else 0xff15181e.toInt()
    private val secondary = if (dark) 0xffc1c7d3.toInt() else 0xff5a616e.toInt()
    private fun dp(value: Int) = (value * host.resources.displayMetrics.density).roundToInt()
    private fun sp(value: Int) = android.util.TypedValue.applyDimension(
        android.util.TypedValue.COMPLEX_UNIT_SP, value.toFloat(), host.resources.displayMetrics).roundToInt()
    private fun row() = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
    private fun column() = LinearLayout(host).apply { orientation = LinearLayout.VERTICAL }
    private fun text(value: String, size: Int, line: Int, bold: Boolean = false) = TextView(host).apply {
        text = value
        textSize = size.toFloat()
        setTextColor(if (bold) heading else secondary)
        if (bold) typeface = Typeface.DEFAULT_BOLD
        includeFontPadding = false
        TextViewCompat.setLineHeight(this, sp(line))
    }

    private fun verb(title: String) = when (action) {
        "clock.alarm", "timer.start" -> "打开时钟"
        "bluetooth.pick" -> "开始搜索"
        "media.control" -> "发送指令"
        "health.steps", "health.summary" -> "允许本次查询"
        "event.update", "contact.update" -> "保存修改"
        "camera.capture" -> "打开相机"
        "audio.record", "screen.record" -> "开始录制"
        "speech.recognize" -> "开始识别"
        "speech.speak" -> "开始朗读"
        "maps.lookup", "maps.open" -> "打开地图"
        "note.create" -> "打开笔记"
        "mail.compose" -> "打开邮件"
        "print.pdf" -> "打开打印"
        "print.jobs", "downloads.list" -> "查看任务"
        "print.cancel" -> "请求取消打印"
        "downloads.start" -> "开始下载"
        "downloads.cancel" -> "取消下载"
        "downloads.open" -> "查看下载"
        "downloads.save", "photo.save" -> "保存副本"
        "files.export" -> "选择文件夹"
        "provider.publish" -> "发布副本"
        "provider.remove" -> "撤回共享"
        "provider.list" -> "查看共享"
        "settings.set" -> "应用修改"
        "folder.fetch" -> "取用文件"
        "photo.fetch" -> if (title.endsWith("视频")) "取用视频" else "取用照片"
        "shortcut.pin", "widget.pin", "tile.add" -> "请求添加"
        "alarm.cancel" -> "移除旧闹钟"
        "notification.cancel" -> "移除通知"
        "notification.schedule" -> "安排通知"
        else -> if (action.endsWith(".read") || action == "calendar.list") "允许本次读取" else title
    }

    private fun icon() = when (action.substringBefore('.')) {
        "clock", "timer", "alarm", "alarms" -> R.drawable.keeco_alarm
        "event", "calendar", "calendars" -> android.R.drawable.ic_menu_month
        "contact", "contacts" -> android.R.drawable.ic_menu_myplaces
        "photo", "photos", "albums" -> android.R.drawable.ic_menu_gallery
        "camera" -> android.R.drawable.ic_menu_camera
        "audio", "speech" -> android.R.drawable.ic_btn_speak_now
        "assistant" -> android.R.drawable.ic_menu_send
        "maps", "location" -> android.R.drawable.ic_menu_mapmode
        "settings" -> android.R.drawable.ic_menu_preferences
        "downloads", "folder", "files", "provider" -> android.R.drawable.ic_menu_save
        else -> android.R.drawable.ic_menu_info_details
    }

    private fun button(value: String, primary: Boolean, clicked: () -> Unit) = Button(host).apply {
        id = if (primary) android.R.id.button1 else android.R.id.button2
        if (action == "assistant.take" || action.startsWith("installer.") || action.startsWith("screening.") ||
            action.startsWith("messageApp.") || action.startsWith("magnifier.") || action.startsWith("devicePolicy.") ||
            action.startsWith("ble.") || action.startsWith("bluetooth.") || action.startsWith("wifiSetup.") ||
            action == "media.control" || action == "usb.pick" || action == "nfcTag.write" || action.startsWith("health.") ||
            action == "shortcut.pin" || action == "tile.add" || action == "widget.pin" || action == "files.export" ||
            action == "folder.fetch" || action == "file.pick" ||
            action.startsWith("event.") || action == "settings.set" || action == "notification.schedule" ||
            action.startsWith("contact.") || action.startsWith("photo."))
            filterTouchesWhenObscured = true
        isAllCaps = false
        text = value
        textSize = 16f
        setTextColor(if (primary) Color.WHITE else heading)
        setPadding(dp(8), dp(10), dp(8), dp(10))
        minWidth = 0
        minHeight = dp(48)
        stateListAnimator = null
        val fill = if (primary) GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
            intArrayOf(0xff356dff.toInt(), 0xff344fe5.toInt()))
        else GradientDrawable().apply { setColor(if (dark) 0xff353b46.toInt() else 0xffeceef1.toInt()) }
        fill.cornerRadius = dp(26).toFloat()
        backgroundTintList = null
        background = RippleDrawable(ColorStateList.valueOf(0x26000000), fill, null)
        setOnClickListener { if (isShowing) { dismiss(); clicked() } }
    }

    private fun grip(surface: View) = FrameLayout(host).apply {
        addView(View(host).apply {
            background = GradientDrawable().apply { setColor(if (dark) 0xff626874.toInt() else 0xffc5cad3.toInt()); cornerRadius = dp(3).toFloat() }
        }, FrameLayout.LayoutParams(dp(40), dp(5), Gravity.CENTER))
        var start = 0f
        setOnTouchListener { v, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { start = event.rawY; surface.animate().cancel() }
                MotionEvent.ACTION_MOVE -> surface.translationY = (event.rawY - start).coerceAtLeast(0f)
                MotionEvent.ACTION_UP -> {
                    v.performClick()
                    if (surface.translationY > dp(48)) cancel() else surface.animate().translationY(0f).setDuration(150).start()
                }
                MotionEvent.ACTION_CANCEL -> surface.animate().translationY(0f).setDuration(150).start()
            }
            true
        }
    }

    private fun clock(detail: String): View {
        val time = detail.substringBefore('\n')
        val stacked = config.screenWidthDp < 390 || config.fontScale > 1.1f || action == "timer.start"
        return (if (stacked) column() else row()).apply {
            val digits = text(time, if (action == "clock.alarm") 58 else 42, if (action == "clock.alarm") 73 else 56, true)
            digits.letterSpacing = -0.03f
            digits.setTextColor(heading)
            addView(digits)
            addView(column().apply {
                if (!stacked) setPadding(dp(17), 0, 0, 0)
                addView(text(detail.substringAfter('\n'), 16, 24).apply { setTextColor(heading) })
                addView(text(if (action == "clock.alarm") "手机本地时间" else "时长 · 时分秒", 14, 21))
            })
        }
    }

    fun presentCalendar(data: KeecoEventCreation, reject: () -> Unit, approve: () -> Unit) {
        presentChoices(data.title, data.scope, "选择日历", data.choices, reject, data.review,
            !data.requiresChoice, data::select, approve)
    }

    fun presentChoices(title: String, detail: String, prompt: String, items: List<Pair<String, String>>,
                       reject: () -> Unit, review: KeecoRecordChange.Review? = null, preselect: Boolean = false,
                       select: (Int) -> Unit, approve: () -> Unit) {
        val choices = RadioGroup(host).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(18), 0, 0)
            addView(text(prompt, 15, 22, true))
        }
        val radios = items.mapIndexed { index, (name, account) ->
            RadioButton(host).apply {
                id = View.generateViewId()
                filterTouchesWhenObscured = true
                text = android.text.SpannableString("$name\n$account").apply {
                    setSpan(android.text.style.StyleSpan(Typeface.BOLD), 0, name.length, 0)
                    setSpan(android.text.style.RelativeSizeSpan(0.88f), name.length + 1, length, 0)
                    setSpan(android.text.style.ForegroundColorSpan(secondary), name.length + 1, length, 0)
                }
                textSize = 16f
                setTextColor(heading)
                setPadding(dp(10), dp(10), dp(12), dp(10))
                setLineSpacing(dp(2).toFloat(), 1f)
                minHeight = dp(64)
                buttonTintList = ColorStateList.valueOf(if (dark) 0xff95afff.toInt() else 0xff356dff.toInt())
                choices.addView(this, RadioGroup.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                    topMargin = dp(8)
                })
                if (preselect && index == 0) choices.check(id)
            }
        }
        present(title, detail, choices, false, reject, review, approve)
        val save = checkNotNull(findViewById<Button>(android.R.id.button1))
        fun update() {
            val index = radios.indexOfFirst { it.id == choices.checkedRadioButtonId }
            if (index >= 0) select(index)
            save.isEnabled = index >= 0
            save.alpha = if (save.isEnabled) 1f else 0.42f
            radios.forEach { radio ->
                radio.background = GradientDrawable().apply {
                    cornerRadius = dp(14).toFloat()
                    val accent = if (dark) 0xff95afff.toInt() else 0xff356dff.toInt()
                    setColor(if (radio.isChecked) 0x15356dff else Color.TRANSPARENT)
                    setStroke(dp(1), if (radio.isChecked) accent else if (dark) 0xff424b58.toInt() else 0xffdee3ed.toInt())
                }
            }
        }
        choices.setOnCheckedChangeListener { _, _ -> update() }
        update()
    }

    fun present(title: String, detail: String, preview: View?, denied: Boolean, reject: () -> Unit, review: KeecoRecordChange.Review? = null, approve: () -> Unit) {
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        setCanceledOnTouchOutside(true)
        setOnCancelListener { reject() }
        val panel = column().apply {
            background = GradientDrawable().apply {
                setColor(if (dark) 0xff1c2028.toInt() else Color.WHITE)
                cornerRadii = FloatArray(8) { if (it < 4) dp(30).toFloat() else 0f }
            }
            setPadding(dp(24), 0, dp(24), dp(32))
        }
        panel.addView(grip(panel), MATCH_PARENT, dp(37))
        val content = column()
        val showIcon = review == null && action != "wifiSetup.save" && action != "nfcTag.write"
        content.addView(row().apply {
            if (showIcon) addView(ImageView(host).apply {
                setImageResource(icon())
                setColorFilter(if (dark) 0xff96c4a2.toInt() else 0xff598b64.toInt())
            }, dp(29), dp(29))
            addView(text(title, 19, 28, true), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply {
                setMargins(if (showIcon) dp(10) else 0, 0, dp(8), 0)
            })
            val target = when (action.substringBefore('.')) {
                "clock", "timer" -> "系统时钟"
                "event", "calendar", "calendars" -> "系统日历"
                "contact", "contacts" -> "系统通讯录"
                "photo", "photos", "albums" -> "系统相册"
                "print" -> "系统打印"
                "downloads" -> "系统下载"
                "files" -> "系统文件"
                "assistant" -> "系统助手"
                "installer" -> "系统安装"
                "messageApp" -> "系统短信"
                "screening" -> "来电筛选"
                "magnifier" -> "系统放大"
                "ble", "bluetooth" -> "低功耗蓝牙"
                "wifiSetup" -> "Android"
                "media" -> "Android"
                "health" -> "Health Connect"
                "shortcut", "widget" -> "系统桌面"
                "tile" -> "快捷设置"
                "nfcTag" -> "NFC 标签"
                "devicePolicy" -> "系统管理"
                else -> "这台 Android"
            }
            if (config.fontScale < 1.5f) addView(text(target, 14, 21))
        }, MATCH_PARENT, WRAP_CONTENT)
        if (review != null) {
            fun append(view: View) = content.addView(view, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(18) })
            if (review.name.isNotEmpty()) append(text(review.name, 24, 35, true).apply {
                if (action == "installer.install") breakStrategy = android.text.Layout.BREAK_STRATEGY_BALANCED
            })
            for (field in review.fields) {
                val stacked = config.fontScale > 1.3f || config.screenWidthDp < 340 ||
                    action.startsWith("contact.") && field.value.lineSequence().any { it.length > 22 } ||
                    action == "downloads.start" || action == "installer.install" || action.startsWith("messageApp.")
                append((if (stacked) column() else row()).apply {
                    addView(text(field.name, 15, 22))
                    val value = text(field.value, 16, 24, field.changed).apply { setTextColor(heading) }
                    if (stacked) addView(value) else {
                        value.gravity = Gravity.END
                        addView(value, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { leftMargin = dp(12) })
                    }
                })
            }
        }
        val timing = action == "clock.alarm" || action == "timer.start"
        if (timing) content.addView(clock(detail), LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(18) })
        if (preview != null) content.addView(preview, MATCH_PARENT, WRAP_CONTENT)
        content.addView(View(host).apply { setBackgroundColor(if (dark) 0x29ffffff else 0x1717377c) },
            LinearLayout.LayoutParams(MATCH_PARENT, dp(1)).apply { setMargins(0, dp(18), 0, dp(18)) })
        val hint = when (action) {
            "clock.alarm" -> "系统时钟可能直接设置闹钟，请打开后核对。"
            "timer.start" -> "系统时钟可能立即开始计时，请打开后核对。"
            else -> detail
        }
        content.addView(text(hint, 15, 23))
        panel.addView(ScrollView(host).apply { addView(content, MATCH_PARENT, WRAP_CONTENT) },
            LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, 1f))
        panel.addView(row().apply {
            val back = if (action == "print.cancel" || action == "downloads.cancel") "返回" else "取消"
            addView(button(back, false, reject), LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.30f))
            addView(button(if (denied) "去设置" else primaryLabel ?: verb(title), true, approve),
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.70f).apply { leftMargin = dp(12) })
        }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(18) })
        setContentView(panel)
        window?.apply {
            setGravity(Gravity.BOTTOM)
            setDimAmount(0.32f)
            setBackgroundDrawable(Color.TRANSPARENT.toDrawable())
            setLayout(if (config.screenWidthDp > 600) dp(600) else MATCH_PARENT, WRAP_CONTENT)
        }
        show()
    }
}
