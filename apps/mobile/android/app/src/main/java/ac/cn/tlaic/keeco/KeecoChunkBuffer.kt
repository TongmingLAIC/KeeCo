package ac.cn.tlaic.keeco

import java.io.ByteArrayOutputStream

/** Bounded native bytes. A read copies only its chunk, never the whole source. */
internal class KeecoChunkBuffer(private val limit: Int) : ByteArrayOutputStream() {
    init { require(limit > 0) }
    @Synchronized override fun reset() {
        buf.fill(0, 0, count)
        super.reset()
    }
    @Synchronized override fun write(value: Int) {
        require(count < limit) { "byte_budget_exceeded" }
        super.write(value)
    }
    @Synchronized override fun write(bytes: ByteArray, offset: Int, length: Int) {
        require(length >= 0 && length <= limit - count) { "byte_budget_exceeded" }
        super.write(bytes, offset, length)
    }
    @Synchronized fun copyChunk(offset: Int, maxLength: Int = 65536): ByteArray {
        require(offset >= 0 && offset < count) { "invalid_byte_offset" }
        require(maxLength > 0)
        return buf.copyOfRange(offset, offset + minOf(maxLength, 65536, count - offset))
    }
    @Synchronized fun writePart(destination: java.io.OutputStream, offset: Int, length: Int) {
        require(offset >= 0 && length in 1..(count - offset))
        destination.write(buf, offset, length)
    }
}
