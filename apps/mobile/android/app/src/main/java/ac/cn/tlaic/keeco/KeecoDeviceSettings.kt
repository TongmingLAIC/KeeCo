package ac.cn.tlaic.keeco

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.media.AudioManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.telephony.TelephonyManager
import org.json.JSONArray
import org.json.JSONObject

/** What the device facility needs from an action the person confirms on this device. */
internal interface KeecoDeviceOperation {
    val title: String
    val scope: String
    val confirms: Boolean
    /** Any one of these lets the action run; the system decides which of them the person is offered. */
    val permissions: Array<String>
    val granted: Boolean
    val refusal: String
    /** Where the person can allow what the system did not offer in a prompt. */
    val settings: Intent
    /** A request a system app carries out in place of this app. */
    val handoff: Intent?
    /** The confirm can name the one item only once access is allowed, so it is asked again then. */
    val reconfirms: Boolean get() = false
    val pictured: Boolean get() = false
    /** The one item the confirm is about, for the person to see. Never called on the main thread. */
    fun preview(): android.graphics.Bitmap? = null
    /** A file handed over in place of a result. */
    fun handover(): KeecoDeviceFile? = null
    fun perform(): JSONObject
}

internal class KeecoDeviceFile(val bytes: ByteArray, val mediaType: String, val name: String)

/** The switches only the system's shell identity may flip, reached through the person's own Shizuku grant. */
interface KeecoPrivilegedSettings {
    val ready: Boolean
    fun write(key: String, value: Boolean): Boolean
}

/** The closed catalogue of system settings. A caller names a setting by a catalogue key only, so
 *  no request can reach a system key that is not listed here. */
internal class KeecoDeviceSettings(private val context: Context, val action: String, private val input: JSONObject) : KeecoDeviceOperation {
    companion object {
        val actions = listOf("settings.read", "settings.set", "settings.open")
        private val names = linkedMapOf(
            "display.brightness" to "屏幕亮度", "display.screen-timeout" to "自动锁屏时间", "display.dark-mode" to "深色模式",
            "sound.volume.media" to "媒体音量", "sound.volume.ring" to "铃声音量", "sound.volume.alarm" to "闹钟音量",
            "sound.ringer-mode" to "响铃模式", "focus.do-not-disturb" to "勿扰模式", "network.wifi" to "Wi-Fi", "network.bluetooth" to "蓝牙",
            "network.mobile-data" to "移动数据", "network.airplane-mode" to "飞行模式", "power.battery-saver" to "省电模式"
        )
        private val streams = mapOf("sound.volume.media" to AudioManager.STREAM_MUSIC, "sound.volume.ring" to AudioManager.STREAM_RING, "sound.volume.alarm" to AudioManager.STREAM_ALARM)
        private val writesSystem = setOf("display.brightness", "display.screen-timeout")
        private val writesPolicy = setOf("sound.ringer-mode", "focus.do-not-disturb")
        val writesPrivileged = setOf("display.dark-mode", "network.wifi", "network.bluetooth", "network.mobile-data", "network.airplane-mode", "power.battery-saver")
        @Volatile var privileged: KeecoPrivilegedSettings? = null
    }

    private val key = if (action == "settings.read") null else input.getString("key").also { require(it in names) }
    private val keys = if (action != "settings.read") emptyList() else input.getJSONArray("keys").let { list ->
        require(list.length() in 1..names.size)
        (0 until list.length()).map { index -> list.getString(index).also { require(it in names) } }
    }
    private val target: Any? = if (action != "settings.set") null else input.get("value").let { value ->
        when (key) {
            "display.brightness", in streams -> (value as Int).also { require(it in 0..100) }
            "display.screen-timeout" -> (value as Int).also { require(it in 15..3600) }
            "sound.ringer-mode" -> (value as String).also { require(it in setOf("normal", "vibrate", "silent")) }
            else -> value as Boolean
        }
    }
    private val audio get() = context.getSystemService(AudioManager::class.java)
    private val notices get() = context.getSystemService(NotificationManager::class.java)

    init {
        require(action in actions)
        // The system lets no ordinary app flip these; without the privileged lane only the person can, on the system's own page.
        if (action == "settings.set" && key !in streams && key !in writesSystem && key !in writesPolicy && privileged?.ready != true) throw KeecoDeviceData.Refused("settings_panel_required")
    }

    override val confirms get() = action == "settings.set"
    override val title get() = "修改系统设置"
    override val scope: String
        get() {
            fun shown(value: Any?) = when (value) { true -> "开"; false -> "关"; "normal" -> "响铃"; "vibrate" -> "振动"; "silent" -> "静音"; null -> "未知"; else -> value.toString() }
            return names[key] + "\n" + shown(read(key!!)) + " → " + shown(target)
        }
    override val permissions get() = emptyArray<String>()
    override val granted: Boolean
        get() = action != "settings.set" || (key !in writesSystem || Settings.System.canWrite(context)) && (key !in writesPolicy || notices.isNotificationPolicyAccessGranted)
    override val refusal get() = if (key in writesSystem) "系统设置里还没有允许 KeeCo 修改系统设置。" else "系统设置里还没有允许 KeeCo 使用勿扰权限。"
    override val settings: Intent
        get() = if (key in writesSystem) Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.fromParts("package", context.packageName, null))
        else Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)
    override val handoff: Intent?
        get() = if (action != "settings.open") null else Intent(when (key) {
            "display.brightness", "display.screen-timeout", "display.dark-mode" -> Settings.ACTION_DISPLAY_SETTINGS
            in streams, "sound.ringer-mode" -> if (Build.VERSION.SDK_INT >= 29) Settings.Panel.ACTION_VOLUME else Settings.ACTION_SOUND_SETTINGS
            "focus.do-not-disturb" -> "android.settings.ZEN_MODE_SETTINGS"
            "network.wifi" -> if (Build.VERSION.SDK_INT >= 29) Settings.Panel.ACTION_WIFI else Settings.ACTION_WIFI_SETTINGS
            "network.bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
            "network.mobile-data" -> if (Build.VERSION.SDK_INT >= 29) Settings.Panel.ACTION_INTERNET_CONNECTIVITY else Settings.ACTION_DATA_ROAMING_SETTINGS
            "network.airplane-mode" -> Settings.ACTION_AIRPLANE_MODE_SETTINGS
            else -> Settings.ACTION_BATTERY_SAVER_SETTINGS
        })

    override fun perform(): JSONObject {
        if (action == "settings.read") return JSONObject().put("data", JSONObject().put("settings", JSONArray(keys.map { name ->
            JSONObject().put("key", name).apply { read(name)?.let { put("value", it) } }
        })))
        check(action == "settings.set" && granted)
        val name = key!!; val previous = read(name) ?: error("unreadable")
        val resolver = context.contentResolver
        if (name in writesPrivileged) {
            if (privileged?.write(name, target as Boolean) != true) throw KeecoDeviceData.Refused("settings_panel_required")
            // The system applies these a moment after the request returns.
            val deadline = android.os.SystemClock.elapsedRealtime() + 4000
            while (read(name) != target && android.os.SystemClock.elapsedRealtime() < deadline) android.os.SystemClock.sleep(100)
        } else when (name) {
            "display.brightness" -> check(Settings.System.putInt(resolver, Settings.System.SCREEN_BRIGHTNESS, Math.round((target as Int) * 255 / 100f)))
            "display.screen-timeout" -> check(Settings.System.putInt(resolver, Settings.System.SCREEN_OFF_TIMEOUT, (target as Int) * 1000))
            "sound.ringer-mode" -> audio.ringerMode = when (target) { "silent" -> AudioManager.RINGER_MODE_SILENT; "vibrate" -> AudioManager.RINGER_MODE_VIBRATE; else -> AudioManager.RINGER_MODE_NORMAL }
            "focus.do-not-disturb" -> notices.setInterruptionFilter(if (target == true) NotificationManager.INTERRUPTION_FILTER_PRIORITY else NotificationManager.INTERRUPTION_FILTER_ALL)
            else -> streams.getValue(name).let { stream -> audio.setStreamVolume(stream, Math.round((target as Int) * audio.getStreamMaxVolume(stream) / 100f), 0) }
        }
        return JSONObject().put("data", JSONObject().put("key", name).put("previous", previous).put("current", read(name) ?: error("unreadable")))
    }

    /** The current value in catalogue terms, or null when this device cannot tell. */
    private fun read(name: String): Any? = runCatching<Any?> {
        val resolver = context.contentResolver
        when (name) {
            "display.brightness" -> Math.round(Settings.System.getInt(resolver, Settings.System.SCREEN_BRIGHTNESS) * 100 / 255f).coerceIn(0, 100)
            "display.screen-timeout" -> (Settings.System.getInt(resolver, Settings.System.SCREEN_OFF_TIMEOUT) / 1000).takeIf { it in 15..3600 }
            "display.dark-mode" -> context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
            "sound.ringer-mode" -> when (audio.ringerMode) { AudioManager.RINGER_MODE_SILENT -> "silent"; AudioManager.RINGER_MODE_VIBRATE -> "vibrate"; else -> "normal" }
            "focus.do-not-disturb" -> notices.currentInterruptionFilter != NotificationManager.INTERRUPTION_FILTER_ALL
            "network.wifi" -> (context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager).isWifiEnabled
            "network.bluetooth" -> Settings.Global.getInt(resolver, Settings.Global.BLUETOOTH_ON) == 1
            "network.mobile-data" -> if (Build.VERSION.SDK_INT >= 26) context.getSystemService(TelephonyManager::class.java).isDataEnabled else null
            "network.airplane-mode" -> Settings.Global.getInt(resolver, Settings.Global.AIRPLANE_MODE_ON) == 1
            "power.battery-saver" -> context.getSystemService(PowerManager::class.java).isPowerSaveMode
            else -> streams.getValue(name).let { stream -> Math.round(audio.getStreamVolume(stream) * 100f / audio.getStreamMaxVolume(stream)).coerceIn(0, 100) }
        }
    }.getOrNull()
}
