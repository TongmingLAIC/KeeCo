package ac.cn.tlaic.keeco

import android.hardware.usb.UsbManager
import org.json.JSONArray
import org.json.JSONObject

internal object KeecoUsb {
    // The platform handle and ID are ephemeral. Never put them in a receipt or persist them.
    internal data class Device(val handle: String, val id: Int, val vendor: Int, val product: Int, val category: Int) {
        fun result(count: Int, read: (Int) -> Triple<Int, Int, Int>): JSONObject {
            val rows = JSONArray()
            for (index in 0 until minOf(count, 32)) {
                val (type, subclass, protocol) = read(index)
                rows.put(JSONObject().put("interfaceClass", type).put("subclass", subclass).put("protocol", protocol))
            }
            return JSONObject().put("vendorId", vendor).put("productId", product).put("deviceClass", category)
                .put("interfaces", rows).apply { if (count > 32) put("interfacesTruncated", true) }
        }
    }

    fun pick(task: KeecoSystemTask) {
        task.foreground()
        val manager = task.host.getSystemService(UsbManager::class.java) ?: return task.fail("usb_unavailable")
        fun connected() = manager.deviceList.map { (key, item) ->
            Device(key, item.deviceId, item.vendorId, item.productId, item.deviceClass) to item
        }
        val devices = connected().map { it.first }.sortedBy { it.id }
        choose(task, devices) { selected ->
            val item = connected().singleOrNull { it.first == selected }?.second ?: return@choose null
            val result = selected.result(item.interfaceCount) { index ->
                val part = item.getInterface(index)
                Triple(part.interfaceClass, part.interfaceSubclass, part.interfaceProtocol)
            }
            result.takeIf { connected().count { it.first == selected } == 1 }
        }
    }

    internal fun choose(task: KeecoSystemTask, devices: List<Device>, resolve: (Device) -> JSONObject?) {
        if (devices.size !in 1..100) return task.fail("usb_unavailable")
        val sheet = KeecoActionSheet(task.host, task.action, "查看接口")
        task.dispose { sheet.dismiss() }
        var selected: Device? = null
        sheet.presentChoices("选择 USB 外设", "仅查看所选设备的接口类别、子类和协议，最多 32 个。不会打开设备或读取内容。",
            "已连接的设备", devices.mapIndexed { index, device ->
                "设备 ${index + 1} · 类别 ${device.category}" to "厂商 ${device.vendor} · 产品 ${device.product}"
            }, { task.finish("cancelled") }, select = { selected = devices[it] }) {
            task.guard {
                task.foreground()
                val device = selected?.let(resolve) ?: return@guard task.fail("target_changed")
                task.data(JSONObject().put("device", device))
            }
        }
    }
}
