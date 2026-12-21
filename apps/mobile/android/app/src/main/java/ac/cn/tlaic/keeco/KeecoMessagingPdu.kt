package ac.cn.tlaic.keeco

import java.nio.charset.Charset

/** OMA MMS encapsulation uses length-prefixed fields and WSP short integers.
 * Network data is bounded before slicing. No SMIL, HTML or remote parts are executed. */
internal class KeecoMessagingPdu(private val data: ByteArray) {
    data class Notice(val transaction: String, val address: String, val location: String, val size: Long)
    data class Part(val type: String, val data: ByteArray, val charset: Charset = Charsets.UTF_8)
    private var offset = 0
    private fun next() = data[offset].toInt() and 255
    private fun byte() = next().also { offset++ }
    private fun take(n: Int): ByteArray {
        require(n in 0..(data.size - offset))
        return data.copyOfRange(offset, offset + n).also { offset += n }
    }
    private fun uint(): Int {
        var value = 0
        repeat(4) {
            val part = byte()
            value = (value shl 7) or (part and 127)
            if (part < 128) return value
        }
        error("invalid length")
    }
    private fun length() = byte().also { require(it <= 31) }.let { if (it == 31) uint() else it }
    private fun integer(): Long {
        val n = byte()
        if (n >= 128) return (n and 127).toLong()
        require(n in 1..7)
        var value = 0L
        repeat(n) { value = (value shl 8) or byte().toLong() }
        return value
    }
    private fun string(): String {
        if (next() == 127) byte()
        val start = offset
        while (byte() != 0) require(offset - start < 4096)
        return String(data, start, offset - start - 1, Charsets.ISO_8859_1)
    }
    private fun skipValue() {
        when (next()) {
            in 0..31 -> take(length())
            in 32..127 -> string()
            else -> byte()
        }
    }
    private fun field(): Int {
        if (next() >= 128) return byte()
        string()
        return 0
    }

    fun notice(): Notice {
        require(data.size in 3..65536 && byte() == 0x8c && byte() == 0x82)
        var address = ""
        var transaction = ""
        var location = ""
        var size = 0L
        while (offset < data.size) {
            when (field()) {
                0x98 -> transaction = string()
                0x83 -> location = string()
                0x8e -> size = integer()
                0x89 -> {
                    val from = KeecoMessagingPdu(take(length()))
                    if (from.byte() == 0x80) {
                        if (from.next() <= 31) { from.length(); from.integer() }
                        address = from.string().substringBefore("/TYPE=").take(256)
                    }
                }
                else -> skipValue()
            }
        }
        require(transaction.length in 1..256 && location.length in 1..2048)
        return Notice(transaction, address, location, size)
    }

    private fun media(): Part {
        val value = if (next() <= 31) KeecoMessagingPdu(take(length())) else this
        val mime = if (value.next() < 128) value.string().lowercase() else when (value.byte() and 127) {
            3 -> "text/plain"
            0x1d -> "image/gif"
            0x1e -> "image/jpeg"
            0x20 -> "image/png"
            0x23 -> "application/vnd.wap.multipart.mixed"
            0x33 -> "application/vnd.wap.multipart.related"
            0x3e -> "application/vnd.wap.mms-message"
            else -> "application/octet-stream"
        }
        var charset = Charsets.UTF_8
        if (value !== this && value.offset < value.data.size && value.next() == 0x81) {
            value.byte()
            charset = when (value.integer().toInt()) {
                4 -> Charsets.ISO_8859_1
                1015 -> Charsets.UTF_16
                else -> Charsets.UTF_8
            }
        }
        return Part(mime, byteArrayOf(), charset)
    }

    fun retrieve(transaction: String): List<Part> {
        require(data.size in 3..MAX_SIZE && byte() == 0x8c && byte() == 0x84)
        while (offset < data.size) {
            when (field()) {
                0x98 -> require(transaction == string())
                0x99 -> require(byte() == 128)
                0x84 -> {
                    val encoding = media()
                    if (encoding.type == "text/plain") return listOf(encoding.copy(data = take(data.size - offset)))
                    require(encoding.type in setOf("application/vnd.wap.multipart.related",
                        "application/vnd.wap.multipart.mixed", "multipart/related", "multipart/mixed"))
                    val count = uint()
                    require(count in 1..64)
                    return List(count) {
                        val size = uint()
                        val bytes = uint()
                        val header = KeecoMessagingPdu(take(size)).media()
                        header.copy(data = take(bytes))
                    }.also { require(offset == data.size) }
                }
                else -> skipValue()
            }
        }
        error("missing content")
    }

    companion object { const val MAX_SIZE = 8 * 1024 * 1024 }
}
