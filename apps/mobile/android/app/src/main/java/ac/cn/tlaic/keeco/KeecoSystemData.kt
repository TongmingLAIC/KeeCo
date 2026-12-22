package ac.cn.tlaic.keeco

import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.usb.UsbManager
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.nfc.tech.Ndef
import android.os.Bundle
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

internal object KeecoSystemData {
    fun control(task: KeecoSystemTask, confirm: (String, String, () -> Unit) -> Unit) =
        KeecoMediaControl(task).prepare(confirm)

    fun execute(task: KeecoSystemTask) {
        val host = task.host
        when (task.action) {
            "notifications.read" -> {
                val rows = KeecoDeviceNotifications.notifications(host, task.account)
                task.data(JSONObject().put("notifications", JSONArray(rows.take(100))).put("truncated", rows.size > 100))
            }
            "notification.cancel" -> {
                if (KeecoDeviceNotifications.cancel(host, task.account, task.input.getString("ref"), false)) task.finish("completed")
                else task.fail("notification_unavailable")
            }
            "usb.read" -> {
                val items = host.getSystemService(UsbManager::class.java).deviceList.values.toList()
                val devices = items.take(100).map {
                    JSONObject().put("vendorId", it.vendorId).put("productId", it.productId).put("deviceClass", it.deviceClass)
                }
                task.data(JSONObject().put("devices", JSONArray(devices)).put("truncated", items.size > devices.size))
            }
            "mediaSessions.read" -> KeecoMediaControl.read(task)
            else -> error("unsupported")
        }
    }

    fun steps(task: KeecoSystemTask) {
        task.foreground()
        val manager = task.host.getSystemService(SensorManager::class.java)
        val sensor = manager.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) ?: return task.fail("steps_unavailable")
        val listener = object : SensorEventListener {
            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
            override fun onSensorChanged(event: SensorEvent) {
                val value = event.values.firstOrNull() ?: return
                if (event.sensor.type == Sensor.TYPE_STEP_COUNTER && value.isFinite() && value in 0f..Int.MAX_VALUE.toFloat())
                    task.data(JSONObject().put("steps", value.toLong()))
            }
        }
        task.dispose { manager.unregisterListener(listener) }
        if (!manager.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_NORMAL)) task.fail("steps_unavailable")
        else task.later(20000) { task.fail("steps_unavailable") }
    }

    fun decode(record: NdefRecord): JSONObject? {
        if (record.tnf != NdefRecord.TNF_WELL_KNOWN) return null
        if (record.type.contentEquals(NdefRecord.RTD_URI)) {
            val uri = record.toUri() ?: return null
            if (uri.scheme !in setOf("https", "http") || uri.host.isNullOrBlank() || uri.userInfo != null || uri.toString().length > 4000) return null
            return JSONObject().put("kind", "url").put("text", uri.toString())
        }
        if (!record.type.contentEquals(NdefRecord.RTD_TEXT)) return null
        val bytes = record.payload
        if (bytes.isEmpty()) return null
        val status = bytes.first().toInt()
        val start = 1 + (status and 63)
        if (start >= bytes.size) return null
        val encoding = if ((status and 128) == 0) Charsets.UTF_8 else Charsets.UTF_16
        val text = encoding.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes, start, bytes.size - start)).toString()
        if (text.isBlank() || text.length > 4000) return null
        return JSONObject().put("kind", "text").put("text", text)
    }

    fun readTag(task: KeecoSystemTask) {
        task.foreground()
        val adapter = NfcAdapter.getDefaultAdapter(task.host)
        if (adapter?.isEnabled != true) return task.fail("nfc_unavailable")
        val consumed = AtomicBoolean()
        task.dispose { adapter.disableReaderMode(task.host) }
        adapter.enableReaderMode(task.host, { tag ->
            if (consumed.compareAndSet(false, true) && task.active) {
                val data = runCatching { Ndef.get(tag)?.cachedNdefMessage?.records?.firstOrNull()?.let(::decode) }.getOrNull()
                if (data == null) task.fail("nfc_unsupported_record") else task.data(data)
            }
        }, NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V, Bundle())
        task.later(45000) { task.fail("nfc_timeout") }
    }
}
