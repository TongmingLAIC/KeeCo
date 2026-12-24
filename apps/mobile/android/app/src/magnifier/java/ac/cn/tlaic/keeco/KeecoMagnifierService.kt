package ac.cn.tlaic.keeco

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.MagnificationConfig
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Region
import android.os.Build
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import androidx.annotation.RequiresApi
import org.json.JSONObject
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

/** This service is registered only in the optional magnifier build. It subscribes
 * to no accessibility events and holds no view, window, text or screenshot data. */
class KeecoMagnifierService : AccessibilityService() {
    companion object {
        internal val actions = setOf("magnifier.status", "magnifier.settings", "magnifier.set", "magnifier.reset")
        private const val UNAVAILABLE = "magnifier_unavailable"
        private var connected = WeakReference<KeecoMagnifierService>(null)

        internal fun supported(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < 34) return false
            return try {
                val name = ComponentName(context, KeecoMagnifierService::class.java)
                val info = context.packageManager.getServiceInfo(name, PackageManager.ComponentInfoFlags.of(0))
                info.enabled && info.exported && info.permission == Manifest.permission.BIND_ACCESSIBILITY_SERVICE
            } catch (_: PackageManager.NameNotFoundException) { false }
        }

        private fun response(status: KeecoMagnifierControl.Status?) = JSONObject()
            .put("connected", status != null)
            .put("active", status?.state?.active == true)
            .put("controlled", status?.controlled == true)
            .put("scale", status?.state?.scale ?: 1f)

        internal fun sessionChanged() {
            if (Build.VERSION.SDK_INT >= 34) connected.get()?.release(disconnected = false)
        }

        internal fun perform(task: KeecoSystemTask) {
            if (Build.VERSION.SDK_INT < 34 || !supported(task.host)) return task.fail(UNAVAILABLE)
            val scale = if (task.action == "magnifier.set") {
                val value = task.input.opt("scale")
                require(task.input.length() == 1 && value is Int && value in 2..4)
                value
            } else {
                require(task.input.length() == 0)
                null
            }
            KeecoNativeSessions.guarded(task) {
                val service = connected.get()
                when (task.action) {
                    "magnifier.settings" -> {
                        task.host.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                        task.finish("opened")
                    }
                    "magnifier.status" -> task.data(response(service?.control?.status(checkNotNull(task.jobTicket))))
                    "magnifier.set", "magnifier.reset" -> {
                        if (service == null) task.fail(UNAVAILABLE) else service.review(task, scale)
                    }
                    else -> task.fail(UNAVAILABLE)
                }
            }
        }
    }

    private var pending: KeecoSystemTask? = null
    private var watching = false
    private lateinit var control: KeecoMagnifierControl
    private lateinit var listener: MagnificationController.OnMagnificationChangedListener

    @RequiresApi(34)
    private fun snapshot(config: MagnificationConfig?): KeecoMagnifierControl.State {
        if (config == null || config.isActivated && (!config.scale.isFinite() || config.scale < 1f))
            throw KeecoDeviceData.Refused(UNAVAILABLE)
        return KeecoMagnifierControl.State(config.isActivated, config.mode, if (config.isActivated) config.scale else 1f)
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        if (Build.VERSION.SDK_INT < 34) return
        val controller = magnificationController
        control = KeecoMagnifierControl({ snapshot(controller.magnificationConfig) }) { target ->
            if (target == null) controller.resetCurrentMagnification(false)
            else controller.setMagnificationConfig(MagnificationConfig.Builder()
                .setActivated(true).setScale(target.toFloat()).build(), false)
        }
        listener = object : MagnificationController.OnMagnificationChangedListener {
            override fun onMagnificationChanged(controller: MagnificationController, region: Region, config: MagnificationConfig) {
                if (!watching || connected.get() !== this@KeecoMagnifierService) return
                val state = runCatching { snapshot(config) }.getOrNull()
                if (state != null) control.observed(state) else control.observed(KeecoMagnifierControl.State(false, 0, 1f))
                unwatchIfIdle()
            }

            @Deprecated("Android 14 uses MagnificationConfig")
            override fun onMagnificationChanged(controller: MagnificationController, region: Region,
                scale: Float, centerX: Float, centerY: Float) = Unit
        }
        connected = WeakReference(this)
    }

    private fun unwatchIfIdle() {
        if (watching && !control.observing) {
            watching = false
            runCatching { magnificationController.removeListener(listener) }
        }
    }

    @RequiresApi(34)
    private fun review(task: KeecoSystemTask, scale: Int?) {
        val ticket = checkNotNull(task.jobTicket)
        val reviewed = control.review(ticket, scale)
        val current = reviewed.state.scale
        val from = if (current == current.roundToInt().toFloat()) current.roundToInt().toString() else current.toString()
        val title = if (scale == null) "还原本机屏幕" else "放大本机屏幕"
        val detail = "当前 ${from}× → 请求 ${scale ?: 1}×\n影响这台设备的屏幕，包括其他应用。\n" +
            (if (scale != null) "全屏放大后，可用双指拖动查看其他区域。\n" else "") +
            "KeeCo 通过无障碍服务读取系统放大状态和倍率，以调整屏幕显示。不读取屏幕内容，不代你点击，不上传数据。"
        val sheet = KeecoActionSheet(task.host, task.action, if (scale == null) "确认还原" else "确认放大")
        task.foreground()
        task.host.lifecycle.addObserver(task)
        pending = task
        task.dispose {
            if (pending === task) pending = null
            sheet.dismiss()
        }
        sheet.present(title, detail, null, false, { task.finish("cancelled") }) {
            task.guard {
                val result = KeecoNativeSessions.guarded(task) {
                    if (connected.get() !== this || pending !== task) throw KeecoDeviceData.Refused(UNAVAILABLE)
                    if (!watching) {
                        magnificationController.addListener(listener)
                        watching = true
                    }
                    try { control.confirm(ticket, scale, reviewed) }
                    finally { unwatchIfIdle() }
                }
                task.data(response(result))
            }
        }
    }

    private fun release(disconnected: Boolean) {
        pending?.let { task ->
            if (disconnected) task.fail(UNAVAILABLE)
            else if (!KeecoNativeSessions.valid(task)) task.fail(KeecoNativeSessions.MAGNIFIER_EXPIRED)
        }
        runCatching {
            control.releaseUnless { !disconnected && KeecoNativeSessions.valid(KeecoNativeSessions.MAGNIFIER, it) }
        }
        unwatchIfIdle()
        if (disconnected) connected.clear()
    }

    private fun disconnect() {
        if (connected.get() === this) release(disconnected = true)
    }

    override fun onUnbind(intent: Intent?): Boolean {
        disconnect()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
}
