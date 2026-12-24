package ac.cn.tlaic.keeco

import android.Manifest.permission.BLUETOOTH_CONNECT
import android.Manifest.permission.BLUETOOTH_SCAN
import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import org.json.JSONObject
import kotlin.math.roundToInt

internal object KeecoBluetooth {
    val actions = setOf("bluetooth.pick", "ble.status", "ble.battery")

    fun supported(context: Context, action: String): Boolean = Build.VERSION.SDK_INT >= 31 && action in actions &&
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE) &&
        runCatching { context.getSystemService(BluetoothManager::class.java)?.adapter != null }.getOrDefault(false)

    @RequiresApi(31)
    fun perform(task: KeecoSystemTask, confirm: (String, String, () -> Unit) -> Unit) {
        require(task.input.length() == 0)
        if (!supported(task.host, task.action)) return task.fail("bluetooth_unavailable")
        val adapter = task.host.getSystemService(BluetoothManager::class.java)?.adapter
            ?: return task.fail("bluetooth_unavailable")
        val use = Operation(task, adapter)
        when (task.action) {
            "bluetooth.pick" -> {
                use.foreground()
                confirm("选择附近的蓝牙设备", "仅在前台搜索 12 秒。只返回你选择的一台设备的广播名称和信号强度。不连接、不配对，信号强度不能代表距离。") {
                    task.guard { use.authorize(BLUETOOTH_SCAN, use::scan) }
                }
            }
            "ble.status" -> KeecoNativeSessions.guarded(task) {
                task.data(JSONObject().put("enabled", runCatching { adapter.isEnabled }.getOrNull() ?: JSONObject.NULL)
                    .put("scanGranted", use.granted(BLUETOOTH_SCAN)).put("connectGranted", use.granted(BLUETOOTH_CONNECT)))
            }
            "ble.battery" -> KeecoNativeSessions.guarded(task) {
                use.foreground()
                val sheet = use.sheet("选择设备")
                sheet.present("查看已配对设备电量", "只列出已配对的低功耗蓝牙设备。选好后再确认连接，不会新增配对。",
                    null, false, use::cancel) {
                    task.guard { use.authorize(BLUETOOTH_CONNECT, use::paired) }
                }
            }
        }
    }

    @RequiresApi(31)
    private class Operation(val task: KeecoSystemTask, val adapter: BluetoothAdapter) {
        private val host = task.host
        fun granted(permission: String) = host.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
        fun foreground() {
            task.foreground()
            host.lifecycle.addObserver(task)
        }
        fun cancel() = task.finish("cancelled")
        fun sheet(button: String) = KeecoActionSheet(host, task.action, button).also {
            it.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            task.dispose { it.dismiss() }
        }

        private fun present(work: () -> Unit) {
            if (task.action == "bluetooth.pick") {
                task.foreground()
                if (host.getSystemService(KeyguardManager::class.java).isDeviceLocked)
                    throw KeecoDeviceData.Refused("foreground_required")
                work()
            } else KeecoNativeSessions.guarded(task, work)
        }

        fun authorize(permission: String, proceed: () -> Unit) = present {
            fun start() {
                if (!granted(permission)) return task.fail("permission_denied")
                if (!adapter.isEnabled) return task.fail("bluetooth_off")
                // A permission dialog can pause the activity. After it returns even a pause ends radio use.
                val observer = object : DefaultLifecycleObserver {
                    override fun onPause(owner: LifecycleOwner) = cancel()
                }
                host.lifecycle.addObserver(observer)
                task.dispose { host.lifecycle.removeObserver(observer) }
                proceed()
            }
            if (granted(permission)) start() else {
                KeecoDeviceAccess.asked(host, arrayOf(permission))
                task.requestRuntime(permission) { allowed ->
                    task.later(0) { if (allowed) present(::start) else task.fail("permission_denied") }
                }
            }
        }

        private inner class Choices<T>(title: String, button: String, hint: String, choose: (T) -> Unit) {
            private val group = RadioGroup(host)
            private val sheet = sheet(button)
            private val selected = mutableMapOf<Int, T>()
            private val dark = host.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
            private val color = if (dark) 0xfff4f5f7.toInt() else 0xff15181e.toInt()
            private val confirm: Button
            private val message = TextView(host).apply {
                textSize = 15f
                setTextColor(color)
                accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
                group.addView(this)
            }
            var note: CharSequence
                get() = message.text
                set(value) { message.text = value }

            init {
                sheet.present(title, hint, group, false, ::cancel) {
                    task.guard { present { choose(checkNotNull(selected[group.checkedRadioButtonId])) } }
                }
                confirm = checkNotNull(sheet.findViewById(android.R.id.button1))
                confirm.isEnabled = false
                confirm.alpha = 0.45f
                group.setOnCheckedChangeListener { _, id ->
                    confirm.isEnabled = selected.containsKey(id)
                    confirm.alpha = if (confirm.isEnabled) 1f else 0.45f
                }
            }

            fun add(label: String, item: T) {
                group.addView(RadioButton(host).apply {
                    id = View.generateViewId()
                    selected[id] = item
                    text = label
                    textSize = 16f
                    setTextColor(color)
                    filterTouchesWhenObscured = true
                    minHeight = (52 * resources.displayMetrics.density).roundToInt()
                })
            }
        }

        @SuppressLint("MissingPermission")
        fun scan() {
            if (!granted(BLUETOOTH_SCAN)) return task.fail("permission_denied")
            val scanner = adapter.bluetoothLeScanner ?: return task.fail("bluetooth_unavailable")
            val seen = mutableSetOf<BluetoothDevice>()
            val choices = Choices<KeecoBluetoothData.Nearby>("选择蓝牙设备", "确认选择", "仅分享所选设备的名称和信号强度。") {
                if (!granted(BLUETOOTH_SCAN)) task.fail("permission_denied")
                else task.data(JSONObject().put("name", it.name).put("rssi", it.rssi))
            }
            choices.note = "正在搜索附近的低功耗蓝牙设备…"
            var stopped = false
            val callback = object : ScanCallback() {
                override fun onScanFailed(errorCode: Int) {
                    task.guard { if (!stopped) task.fail("bluetooth_scan_failed") }
                }
                override fun onScanResult(callbackType: Int, result: ScanResult) {
                    task.guard {
                        if (stopped || result.device in seen) return@guard
                        // Never fall back to BluetoothDevice.name or the hardware address.
                        val item = KeecoBluetoothData.nearby(result.scanRecord?.deviceName, result.rssi) ?: return@guard
                        seen.add(result.device)
                        choices.add("${item.name} · ${item.rssi} dBm", item)
                        if (seen.size >= 100) stop()
                    }
                }
                fun stop() {
                    if (stopped) return
                    stopped = true
                    runCatching { scanner.stopScan(this) }
                    if (!task.active) return
                    if (seen.isEmpty()) task.fail(if (adapter.isEnabled) "bluetooth_no_devices" else "bluetooth_off")
                    else choices.note = "搜索已结束。请选择一台设备。"
                }
            }
            task.dispose { callback.stop() }
            scanner.startScan(callback)
            task.later(12000) { callback.stop() }
        }

        @SuppressLint("MissingPermission")
        fun paired() {
            if (!granted(BLUETOOTH_CONNECT)) return task.fail("permission_denied")
            val devices = adapter.bondedDevices.filter {
                it.bondState == BluetoothDevice.BOND_BONDED &&
                    (it.type == BluetoothDevice.DEVICE_TYPE_LE || it.type == BluetoothDevice.DEVICE_TYPE_DUAL)
            }.map { it to KeecoBluetoothData.name(it.name) }.sortedBy { it.second }
            if (devices.isEmpty()) return task.fail("bluetooth_no_devices")
            val choices = Choices<Pair<BluetoothDevice, String>>("选择已配对设备", "连接并读取",
                "仅读取所选设备的标准电池电量，最多 8 组。完成后立即断开，不写入设备。") { (device, name) ->
                if (!granted(BLUETOOTH_CONNECT)) return@Choices task.fail("permission_denied")
                if (!adapter.isEnabled) return@Choices task.fail("bluetooth_off")
                if (KeecoBluetoothData.name(device.name) != name) return@Choices task.fail("ble_connection_failed")
                val progress = sheet("连接中")
                progress.present("正在读取电量", "正在连接所选设备。取消将断开本次连接。", null, false, ::cancel) {}
                progress.findViewById<Button>(android.R.id.button1)?.visibility = View.GONE
                KeecoBluetoothBattery(task, device, name).start()
            }
            choices.note = "已配对的低功耗蓝牙设备"
            devices.forEach { choices.add(it.second, it) }
        }
    }
}
