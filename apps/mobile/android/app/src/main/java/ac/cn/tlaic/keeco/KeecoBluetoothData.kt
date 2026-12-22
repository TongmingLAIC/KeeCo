package ac.cn.tlaic.keeco

import java.text.Normalizer

internal object KeecoBluetoothData {
    data class Nearby(val name: String, val rssi: Int)

    private val controls = Regex("[\\p{Cc}\\p{Cf}\\p{Z}]+")
    private val address = Regex("[0-9a-fA-F]{12}")
    private val separators = Regex("[\\s.:_-]")

    fun name(raw: String?, max: Int = 200): String {
        val clean = Normalizer.normalize(raw.orEmpty(), Normalizer.Form.NFKC)
            .replace(controls, " ").trim()
        // Some peripherals broadcast their address as their local name.
        if (address.containsMatchIn(clean.replace(separators, ""))) return "未命名设备"
        return clean.take(max).dropLastWhile { it.isHighSurrogate() }.trimEnd().ifEmpty { "未命名设备" }
    }

    fun nearby(raw: String?, rssi: Int): Nearby? =
        if (rssi in -127 until 127) Nearby(name(raw), rssi) else null

    fun battery(value: ByteArray?): Int? = value?.singleOrNull()?.toInt()?.takeIf { it in 0..100 }
}
