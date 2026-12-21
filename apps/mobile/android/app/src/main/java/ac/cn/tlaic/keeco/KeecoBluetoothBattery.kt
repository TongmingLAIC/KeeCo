package ac.cn.tlaic.keeco

import android.Manifest.permission.BLUETOOTH_CONNECT
import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothProfile
import android.content.pm.PackageManager
import androidx.annotation.RequiresApi
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

// A service instance need not identify a left or right battery. Keep only discovery order.
internal class KeecoBatteryReadings<T : Any>(private val entries: List<T>) {
    init { require(entries.size in 1..8) }
    private val readings = mutableListOf<Int>()
    val next get() = entries.getOrNull(readings.size)
    fun accept(item: T, value: Int?): Boolean {
        if (next !== item || value == null || value !in 0..100) return false
        readings.add(value)
        return true
    }
    fun result(name: String) = JSONObject().put("name", name).apply {
        check(next == null)
        if (readings.size == 1) put("level", readings.single()) else put("levels", JSONArray(readings))
    }
}

@RequiresApi(31)
@SuppressLint("MissingPermission")
internal class KeecoBluetoothBattery(
    private val task: KeecoSystemTask,
    private val device: BluetoothDevice,
    private val name: String
) : BluetoothGattCallback() {
    companion object {
        private val BATTERY = UUID.fromString("0000180f-0000-1000-8000-00805f9b34fb")
        private val LEVEL = UUID.fromString("00002a19-0000-1000-8000-00805f9b34fb")
        private const val FAILED = "ble_connection_failed"
        private const val UNSUPPORTED = "ble_battery_unavailable"
    }

    private var client: BluetoothGatt? = null
    private var discovering = false
    private var requested: KeecoBatteryReadings<BluetoothGattCharacteristic>? = null

    private fun checkDevice() {
        if (task.host.checkSelfPermission(BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED)
            throw KeecoDeviceData.Refused("permission_denied")
        // Android may retry a protected characteristic with stronger authentication.
        // Never initiate a connection or a read for a new or no-longer-bonded device.
        if (device.bondState != BluetoothDevice.BOND_BONDED) throw KeecoDeviceData.Refused(FAILED)
    }

    fun start() {
        checkDevice()
        task.dispose {
            val gatt = client
            client = null
            requested = null
            if (gatt != null) {
                runCatching { gatt.disconnect() }
                runCatching { gatt.close() }
            }
        }
        client = device.connectGatt(task.host, false, this, BluetoothDevice.TRANSPORT_LE)
        if (client == null) task.fail(FAILED)
        else task.later(15000) { task.fail(FAILED) }
    }

    private fun use(gatt: BluetoothGatt, work: () -> Unit) = task.later(0) {
        if (client !== gatt) return@later
        KeecoNativeSessions.guarded(task) {
            checkDevice()
            work()
        }
    }

    override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) = use(gatt) {
        if (status != BluetoothGatt.GATT_SUCCESS || newState != BluetoothProfile.STATE_CONNECTED) task.fail(FAILED)
        else if (!discovering) {
            discovering = true
            if (!gatt.discoverServices()) task.fail(FAILED)
        }
    }

    // Never combine readings across two different versions of a peripheral's service table.
    override fun onServiceChanged(gatt: BluetoothGatt) = use(gatt) { task.fail(UNSUPPORTED) }

    override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) = use(gatt) {
        if (!discovering || requested != null || status != BluetoothGatt.GATT_SUCCESS) return@use task.fail(FAILED)
        val services = gatt.services.filter { it.uuid == BATTERY }
        if (services.size !in 1..8 || services.distinctBy { it.instanceId }.size != services.size)
            return@use task.fail(UNSUPPORTED)
        val levels = services.map { service ->
            val item = service.characteristics.singleOrNull { it.uuid == LEVEL } ?: return@use task.fail(UNSUPPORTED)
            if (item.properties and BluetoothGattCharacteristic.PROPERTY_READ == 0) return@use task.fail(UNSUPPORTED)
            item
        }
        if (levels.distinctBy { it.instanceId }.size != levels.size) return@use task.fail(UNSUPPORTED)
        requested = KeecoBatteryReadings(levels)
        if (!gatt.readCharacteristic(levels.first())) task.fail(UNSUPPORTED)
    }

    @Deprecated("Android 12 callback")
    @Suppress("DEPRECATION")
    override fun onCharacteristicRead(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) =
        received(gatt, characteristic, status, characteristic.value)

    override fun onCharacteristicRead(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic,
        value: ByteArray, status: Int) = received(gatt, characteristic, status, value)

    private fun received(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int, value: ByteArray?) {
        val level = KeecoBluetoothData.battery(value)
        use(gatt) {
            val readings = requested
            if (status != BluetoothGatt.GATT_SUCCESS || readings == null || !readings.accept(characteristic, level))
                return@use task.fail(UNSUPPORTED)
            val next = readings.next
            if (next == null) task.data(readings.result(name))
            else if (!gatt.readCharacteristic(next)) task.fail(UNSUPPORTED)
        }
    }
}
