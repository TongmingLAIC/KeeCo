package ac.cn.tlaic.keeco

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.provider.Telephony
import android.telephony.SubscriptionManager
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider

class KeecoMessagingState : ViewModel() {
    internal var thread: Long? = null
    internal var draft: KeecoMessageDraft? = null
    internal var source: KeecoMessage? = null
    internal var sending = false
    internal var loaded = false
    internal var number = ""
}

class KeecoMessagingActivity : AppCompatActivity() {
    private val ui by lazy { KeecoMessagingViews(this) }
    private val state by lazy { ViewModelProvider(this)[KeecoMessagingState::class.java] }
    private lateinit var root: LinearLayout
    private var recipient: EditText? = null
    private var body: EditText? = null
    private var list: LinearLayout? = null
    private var scroll: ScrollView? = null
    private var shown = 40
    private var epoch = 0
    private var sheet: KeecoActionSheet? = null
    private var preview: LinearLayout? = null
    private var resumed = false
    private val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
        override fun onChange(selfChange: Boolean) { if (resumed && list != null) refresh() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT < 29) { finish(); return }
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        if (!BuildConfig.DEBUG) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val light = androidx.core.graphics.ColorUtils.calculateLuminance(ui.page) > 0.5
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
        root = ui.column().apply {
            setBackgroundColor(ui.page)
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            if (Build.VERSION.SDK_INT >= 30) importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(edges.left + ui.dp(16), edges.top, edges.right + ui.dp(16), edges.bottom + ui.dp(12))
            insets
        }
        setContentView(root)
        if (!state.loaded) {
            state.loaded = true
            if (intent?.action == Intent.ACTION_SENDTO) {
                state.draft = KeecoMessageDraft.from(intent)
                if (state.draft == null) toast("无法预填收件人或正文，请重新撰写")
            }
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = back()
        })
    }

    override fun onResume() {
        super.onResume()
        if (!::root.isInitialized) return
        resumed = true
        render()
        if (KeecoMessaging.canRead(this)) {
            for (uri in listOf(Telephony.Sms.CONTENT_URI, Telephony.Mms.CONTENT_URI, Telephony.MmsSms.CONTENT_URI))
                runCatching { contentResolver.registerContentObserver(uri, true, observer) }
        }
    }

    override fun onPause() {
        resumed = false
        epoch++
        preview = null
        contentResolver.unregisterContentObserver(observer)
        sheet?.dismiss()
        sheet = null
        if (body != null) state.draft = currentDraft()
        super.onPause()
    }

    private fun back() {
        if (state.thread == null && state.draft == null) finish()
        else navigate()
    }

    private fun navigate(thread: Long? = null, address: String = "", draft: KeecoMessageDraft? = null,
        source: KeecoMessage? = null) {
        state.thread = thread
        state.number = address
        state.draft = draft
        state.source = source
        shown = 40
        render()
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    private fun currentDraft() = KeecoMessageDraft(recipient?.text?.toString() ?: state.number, body?.text?.toString().orEmpty())

    private fun render() = with(ui) {
        epoch++
        preview = null
        root.removeAllViews()
        recipient = null
        body = null
        scroll = null
        list = null
        val allowed = KeecoMessaging.canRead(this@KeecoMessagingActivity)
        val thread = state.thread
        val creating = allowed && thread == null && state.draft != null
        val heading = when {
            !allowed -> "短信"
            thread != null -> state.number.ifBlank { "未知发件人" }
            creating -> "新建信息"
            else -> "短信"
        }
        root.add(row().apply {
            addView(button("‹") { back() }.apply { textSize = 32f; contentDescription = "返回" })
            addView(label(heading, 20, ink, true).apply { maxLines = 2 }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            if (allowed && !creating && thread == null)
                addView(button("撰写") { navigate(draft = KeecoMessageDraft("", "")) })
        })
        if (!allowed) {
            val held = KeecoMessaging.roleHeld(this@KeecoMessagingActivity)
            root.add(label(if (held) "请在系统应用设置允许读取短信。" else "在 Android 中将 KeeCo 设为默认短信应用后，可查看和回复本机信息。"), 20)
            root.add(button("打开系统设置", true) {
                val action = if (held) Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", packageName, null)) else Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)
                runCatching { startActivity(action) }.onFailure { toast("无法打开系统设置") }
            }, 18)
            return@with
        }
        val panel = column()
        val area = ScrollView(this@KeecoMessagingActivity).apply { addView(panel, MATCH_PARENT, WRAP_CONTENT) }
        root.addView(area, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        if (!creating) {
            list = panel
            scroll = area
            if (thread == null) root.add(button("新建信息", true) {
                navigate(draft = KeecoMessageDraft("", ""))
            }, 12)
            refresh()
        }
        if (creating || thread != null) {
            val line = SubscriptionManager.getDefaultSmsSubscriptionId()
            val route = if (Build.VERSION.SDK_INT >= 29 && SubscriptionManager.isValidSubscriptionId(line))
                "系统默认短信线路 · 订阅 $line" else "请先在系统设置中选择默认短信线路"
            val draft = state.draft ?: KeecoMessageDraft(state.number, "")
            val fields = if (creating) panel else root
            if (creating) {
                fields.add(label("收件人", 14, muted), 16)
                recipient = input(draft.to, "多个号码用分号隔开", true).also { fields.add(it, 8) }
            }
            fields.add(label(route, 14, muted), 12)
            if (creating) fields.add(label("正文", 14, muted), 22)
            val editor = input(draft.body, if (creating) "输入短信内容" else "回复").apply {
                if (creating) { minLines = 6; maxLines = 10; gravity = Gravity.TOP or Gravity.START }
            }
            body = editor
            if (creating) {
                fields.add(editor, 8)
                root.add(button("核对并发送", true) { review() }, 12)
            } else root.add(row().apply {
                addView(editor, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                addView(button("发送", true) { review() }, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT)
                    .apply { leftMargin = dp(8) })
            }, 8)
        }
    }

    private fun refresh() {
        val panel = list ?: return
        val thread = state.thread
        val until = shown
        val request = ++epoch
        val app = applicationContext
        KeecoMessaging.worker.execute {
            val result = runCatching { KeecoMessagingStore.history(app, thread, until + 1) }
            runOnUiThread {
                if (!resumed || request != epoch || panel !== list) return@runOnUiThread
                if (!KeecoMessaging.canRead(this)) { render(); return@runOnUiThread }
                val area = scroll ?: return@runOnUiThread
                val position = area.scrollY
                val oldHeight = panel.height
                val atEnd = !area.canScrollVertically(1)
                panel.removeAllViews()
                preview = null
                with(ui) {
                    val items = result.getOrNull()
                    if (items == null) panel.add(button("无法读取信息，点此重试") { refresh() }, 20)
                    else if (items.isEmpty()) panel.add(label("暂无信息", 16, muted).apply { gravity = Gravity.CENTER }, 60)
                    else {
                        val more = button("查看更多") { shown += 40; refresh() }
                        val displayed = items.take(until)
                        if (thread != null && items.size > until) panel.add(more, 8)
                        for (item in if (thread == null) displayed else displayed.asReversed()) {
                            if (thread == null) panel.add(item(item) { navigate(item.thread, item.address) }, 10)
                            else panel.add(bubble(item, { receive(item) }, {
                                navigate(draft = KeecoMessageDraft(item.address, item.body), source = item)
                            }).apply { if (item.images.isNotEmpty()) add(imagePanel(item), 6) }, 12)
                        }
                        if (thread == null && items.size > until) panel.add(more, 8)
                        if (thread != null) {
                            KeecoMessaging.worker.execute { runCatching { KeecoMessagingStore.markRead(app, displayed) } }
                            area.post {
                                if (area === scroll) {
                                    if (atEnd) area.fullScroll(View.FOCUS_DOWN)
                                    else area.scrollTo(0, position + panel.height - oldHeight)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private fun imagePanel(message: KeecoMessage): LinearLayout = with(ui) {
        val host = column()
        val app = applicationContext
        val frame = column()
        fun show(index: Int) {
            val selected = column()
            preview?.removeAllViews()
            preview = frame
            frame.add(selected)
            selected.add(label("正在读取本机图片", 14, muted))
            KeecoMessaging.worker.execute {
                val bitmap = runCatching {
                    KeecoMessagingImages.preview(app, message.id, message.images[index])
                }.getOrNull()
                runOnUiThread {
                    if (!resumed || frame !== preview || selected.parent !== frame || !KeecoMessaging.canRead(app)) {
                        bitmap?.recycle()
                        return@runOnUiThread
                    }
                    selected.removeAllViews()
                    if (bitmap == null) selected.add(label("图片过大、格式不支持或无法读取", 14, muted))
                    else selected.add(ImageView(this@KeecoMessagingActivity).apply {
                        adjustViewBounds = true
                        maxHeight = dp(300)
                        scaleType = ImageView.ScaleType.FIT_CENTER
                        contentDescription = "彩信图片 " + (index + 1)
                        setImageBitmap(bitmap)
                    })
                    selected.add(row().apply {
                        addView(button("收起图片") { frame.removeAllViews(); preview = null })
                        if (message.images.size > 1) {
                            addView(label((index + 1).toString() + "/" + message.images.size, 14, muted))
                            addView(button("下一张") { show((index + 1) % message.images.size) })
                        }
                    })
                }
            }
        }
        host.addView(button("查看图片（" + message.images.size + "）") { show(0) }, WRAP_CONTENT, WRAP_CONTENT)
        host.add(frame)
        host
    }

    private fun receive(message: KeecoMessage) {
        val app = applicationContext
        sheet = KeecoActionSheet(this, "messageApp.download", "接收彩信").also {
            it.present("接收彩信", "将通过运营商取回彩信，可能产生移动数据费用。", null, false, {}) {
                KeecoMessaging.worker.execute {
                    val ok = runCatching { KeecoMessagingMms.download(app, message.id) }.isSuccess
                    runOnUiThread { if (resumed) toast(if (ok) "已交给系统接收" else "无法接收，请检查线路、彩信大小或稍后重试") }
                }
            }
            styleBars(it)
        }
    }

    private fun styleBars(dialog: KeecoActionSheet) {
        dialog.window?.let {
            val light = androidx.core.graphics.ColorUtils.calculateLuminance(ui.page) > 0.5
            WindowCompat.getInsetsController(it, it.decorView).isAppearanceLightNavigationBars = light
        }
    }

    private fun review() {
        if (state.sending || sheet?.isShowing == true) return
        val draft = currentDraft()
        if (draft.numbers() == null) return toast("请输入 1 至 10 个不重复的电话号码")
        if (draft.body.isBlank()) return toast("请填写短信内容")
        if (checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED)
            return toast("请在系统应用设置允许发送短信")
        val plan = runCatching { KeecoMessagingSms.plan(this, draft) }.getOrNull() ?: return toast("请核对默认短信应用和发送线路")
        val review = KeecoRecordChange.Review(plan.numbers.joinToString("\n"), listOf(
            KeecoRecordChange.Field("发送线路", "系统默认短信线路 · 订阅 " + plan.subscription),
            KeecoRecordChange.Field("正文", draft.body)
        ))
        val hint = "将向 " + plan.numbers.size + " 个号码分别发送，每个号码 " + plan.parts.size + " 条短信。运营商可能收费。"
        sheet = KeecoActionSheet(this, "messageApp.send", "确认发送").also { dialog ->
            if (!BuildConfig.DEBUG) dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            dialog.present("核对并发送", hint, null, false, {}, review) {
                if (resumed && !state.sending && currentDraft() == draft) submit(plan, draft)
            }
            styleBars(dialog)
        }
    }

    private fun submit(plan: KeecoMessagingSms.Plan, draft: KeecoMessageDraft) {
        val app = applicationContext
        val holder = state
        val source = holder.source
        val input = body
        holder.sending = true
        KeecoMessaging.worker.execute {
            val accepted = runCatching { KeecoMessagingSms.submit(app, plan) }.getOrDefault(0)
            if (accepted > 0 && source != null) runCatching { KeecoMessagingStore.discardSentDraft(app, source) }
            runOnUiThread {
                holder.sending = false
                if (accepted == 0) {
                    if (resumed) toast("未能提交，请检查短信权限和发送线路")
                } else {
                    if (resumed) toast("已向系统提交 $accepted 个号码的短信，请查看发送与送达状态")
                    if (input === body && currentDraft() == draft) {
                        holder.draft = null
                        input?.text?.clear()
                        if (holder.thread == null && resumed) navigate()
                    }
                }
            }
        }
    }
}
