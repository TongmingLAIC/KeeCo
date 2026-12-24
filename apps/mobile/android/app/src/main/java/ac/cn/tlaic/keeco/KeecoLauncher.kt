package ac.cn.tlaic.keeco

import android.app.Activity
import android.app.KeyguardManager
import android.app.PendingIntent
import android.app.StatusBarManager
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.service.quicksettings.TileService
import android.util.SizeF
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import androidx.annotation.RequiresApi
import androidx.core.service.quicksettings.PendingIntentActivityWrapper
import androidx.core.service.quicksettings.TileServiceCompat
import androidx.lifecycle.Lifecycle
import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import org.json.JSONArray
import org.json.JSONObject

internal enum class KeecoDestination(
    val key: String, val event: String?, val label: Int, val icon: Int, val button: Int, val tile: Class<out TileService>
) {
    HOME("home", null, R.string.app_name, R.mipmap.ic_launcher, R.id.open_keeco, KeecoHomeTile::class.java),
    PHOTO("photo", "draftPhoto", R.string.entry_photo, R.drawable.keeco_entry_photo, R.id.draft_photo, KeecoPhotoTile::class.java),
    PHOTOS("photos", "draftPhotos", R.string.entry_photos, R.drawable.keeco_entry_photos, R.id.draft_photos, KeecoPhotosTile::class.java),
    FILE("file", "draftFile", R.string.entry_file, R.drawable.keeco_entry_file, R.id.draft_file, KeecoFileTile::class.java);

    val id = "keeco-$key"

    fun intent(context: Context, shortcut: Boolean = false): Intent {
        if (this == HOME) return Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return Intent(context, KeecoLauncherEntry::class.java)
            .setAction(context.packageName + (if (shortcut) ".shortcut." else ".entry.") + key)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    fun pending(context: Context): PendingIntent = PendingIntent.getActivity(context, button,
        intent(context), PendingIntent.FLAG_IMMUTABLE)

    companion object {
        fun parse(action: String, input: JSONObject): KeecoDestination {
            if (input.length() == 0) return HOME
            require(action == "shortcut.pin" || action == "tile.add")
            require(input.length() == 1)
            return entries.first { it != HOME && it.key == input.opt("destination") }
        }
    }
}

internal object KeecoLauncher {
    private const val UNAVAILABLE = "launcher_unavailable"
    private val widget = KeecoHomeWidget::class.java

    @RequiresApi(26)
    private fun pinned(context: Context): List<KeecoDestination> {
        val shortcuts = context.getSystemService(ShortcutManager::class.java).pinnedShortcuts
        return KeecoDestination.entries.filter { target ->
            shortcuts.any { it.id == target.id && it.isEnabled && it.isPinned && it.`package` == context.packageName }
        }
    }

    fun status(task: KeecoSystemTask) {
        if (Build.VERSION.SDK_INT < 26) return task.fail(UNAVAILABLE)
        if (task.account.isBlank() || task.input.length() != 0) return task.fail("permission_denied")
        val host = task.host
        if (host.getSystemService(KeyguardManager::class.java)?.isDeviceLocked != false)
            return task.fail("foreground_required")
        val data = runCatching {
            val ids = AppWidgetManager.getInstance(host).getAppWidgetIds(ComponentName(host, widget))
            JSONObject().put("pinned", JSONArray(pinned(host).map { it.key })).put("widgets", ids.size)
        }.getOrNull() ?: return task.fail(UNAVAILABLE)
        task.data(data)
    }

    fun review(task: KeecoSystemTask): Pair<String, String> {
        val target = KeecoDestination.parse(task.action, task.input)
        val purpose = if (target == KeecoDestination.HOME) "点按后打开 KeeCo。请在系统弹窗中确认添加。"
            else "点按后在 KeeCo 中「" + task.host.getString(target.label) + "」。所选内容只加入本机新草稿，不会自动发送。"
        return when (task.action) {
            "shortcut.pin" -> "添加桌面快捷方式" to purpose
            "tile.add" -> "添加快捷设置磁贴" to purpose
            "widget.pin" -> "添加桌面小组件" to "打开 KeeCo、拍照、选照片或选文件。附件只加入本机新草稿，不会自动发送。"
            else -> error("unsupported")
        }
    }

    fun request(task: KeecoSystemTask) {
        val host = task.host
        val target = KeecoDestination.parse(task.action, task.input)
        val label = host.getString(target.label)
        val icon = Icon.createWithResource(host, target.icon)
        when (task.action) {
            "shortcut.pin" -> if (Build.VERSION.SDK_INT >= 26) {
                val shortcut = ShortcutInfo.Builder(host, target.id).setShortLabel(label)
                    .setActivity(ComponentName(host, MainActivity::class.java))
                    .setIcon(icon).setIntent(target.intent(host, shortcut = true)).build()
                if (host.getSystemService(ShortcutManager::class.java).requestPinShortcut(shortcut, null))
                    return task.finish("opened")
            }
            "widget.pin" -> if (Build.VERSION.SDK_INT >= 26) {
                if (AppWidgetManager.getInstance(host).requestPinAppWidget(
                        ComponentName(host, widget), null, null)) return task.finish("opened")
            }
            "tile.add" -> if (Build.VERSION.SDK_INT >= 33) {
                host.getSystemService(StatusBarManager::class.java).requestAddTileService(
                    ComponentName(host, target.tile), label, icon, host.mainExecutor
                ) { code ->
                    when (code) {
                        StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED -> task.data(JSONObject().put("outcome", "added"))
                        StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED -> task.data(JSONObject().put("outcome", "exists"))
                        StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_NOT_ADDED -> task.finish("cancelled")
                        else -> task.fail("tile_unavailable")
                    }
                }
                return
            }
        }
        task.fail("handler_unavailable")
    }

    // Only the non-exported relay can enqueue a draft. MainActivity never reads launch parameters.
    private class Launch(val detail: String, val expires: Long = SystemClock.elapsedRealtime() + 20000)
    private var waiting: Launch? = null
    private val main by lazy { Handler(Looper.getMainLooper()) }

    fun open(entry: KeecoLauncherEntry) {
        val intent = entry.intent
        if (intent.data != null || intent.clipData != null || intent.selector != null ||
            intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val destination = KeecoDestination.entries.firstOrNull { target ->
            target != KeecoDestination.HOME && (intent.action == target.intent(entry).action ||
                (intent.action == target.intent(entry, shortcut = true).action && Build.VERSION.SDK_INT >= 26 &&
                    target in pinned(entry)))
        } ?: return
        if (entry.getSystemService(KeyguardManager::class.java)?.isDeviceLocked != false) return
        val launch = Launch(requireNotNull(destination.event))
        waiting = launch
        try {
            entry.startActivity(KeecoDestination.HOME.intent(entry))
        } catch (failure: Exception) {
            waiting = null
            throw failure
        }
    }

    @JvmStatic fun resume(host: MainActivity) {
        val launch = waiting ?: return
        fun deliver() {
            if (waiting !== launch) return
            val remaining = launch.expires - SystemClock.elapsedRealtime()
            if (remaining <= 0 || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) ||
                host.getSystemService(KeyguardManager::class.java)?.isDeviceLocked != false) {
                waiting = null
                return
            }
            // The document can already be loaded when a warm resume starts account revalidation.
            // Hold the tap here instead of reissuing a camera or file request after a refusal.
            when (TrustedHostHolder.currentReadiness()) {
                TrustedHostHolder.Readiness.FAILED -> waiting = null
                TrustedHostHolder.Readiness.NOT_READY -> main.postDelayed(::deliver, 180)
                TrustedHostHolder.Readiness.READY -> {
                    if (KeecoBridgePlugin.pushSystemEntry(host.keeCoWebView, launch.detail, remaining))
                        waiting = null
                    else main.postDelayed(::deliver, 180)
                }
            }
        }
        main.post(::deliver)
    }
}

class KeecoLauncherEntry : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (state == null) runCatching { KeecoLauncher.open(this) }
        finish()
    }
}

class KeecoHomeWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        ids.forEach { render(context, manager, it, manager.getAppWidgetOptions(it)) }
    }

    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) {
        render(context, manager, id, options)
    }

    private fun render(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) {
        fun views(compact: Boolean): RemoteViews {
            val layout = if (compact) R.layout.keeco_compact_widget else R.layout.keeco_home_widget
            val view = RemoteViews(context.packageName, layout)
            KeecoDestination.entries.forEach { destination ->
                if (!compact || destination == KeecoDestination.HOME)
                    view.setOnClickPendingIntent(destination.button, destination.pending(context))
            }
            return view
        }
        if (Build.VERSION.SDK_INT >= 31) {
            val tall = views(false).apply {
                setViewVisibility(R.id.widget_time, View.GONE)
                setViewVisibility(R.id.widget_date, View.VISIBLE)
                setViewVisibility(R.id.widget_clock, View.VISIBLE)
                for (icon in listOf(R.id.photo_icon, R.id.photos_icon, R.id.file_icon)) {
                    setViewLayoutWidth(icon, 32f, TypedValue.COMPLEX_UNIT_DIP)
                    setViewLayoutHeight(icon, 32f, TypedValue.COMPLEX_UNIT_DIP)
                }
                for (label in listOf(R.id.photo_label, R.id.photos_label, R.id.file_label))
                    setTextViewTextSize(label, TypedValue.COMPLEX_UNIT_SP, 15f)
            }
            manager.updateAppWidget(id, RemoteViews(mapOf(
                SizeF(48f, 48f) to views(true), SizeF(175f, 105f) to views(false), SizeF(219f, 196f) to tall
            )))
            return
        }
        // A previously installed 1x1 widget must still open KeeCo after upgrading.
        val compact = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH) in 1..174 ||
            options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT) in 1..100
        manager.updateAppWidget(id, views(compact))
    }
}

abstract class KeecoEntryTile : TileService() {
    override fun onClick() {
        super.onClick()
        val target = KeecoDestination.entries.firstOrNull { it.tile == javaClass } ?: return
        val launch = Runnable {
            TileServiceCompat.startActivityAndCollapse(this, PendingIntentActivityWrapper(
                this, target.button, target.intent(this), PendingIntent.FLAG_UPDATE_CURRENT, false))
        }
        if (isLocked) unlockAndRun(launch) else launch.run()
    }
}

class KeecoHomeTile : KeecoEntryTile()
class KeecoPhotoTile : KeecoEntryTile()
class KeecoPhotosTile : KeecoEntryTile()
class KeecoFileTile : KeecoEntryTile()
