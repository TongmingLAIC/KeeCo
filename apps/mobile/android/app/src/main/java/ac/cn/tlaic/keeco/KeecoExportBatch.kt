package ac.cn.tlaic.keeco

import android.os.SystemClock
import java.io.InputStream
import java.io.OutputStream
import java.text.Normalizer

/** A submitted create can leave a copy behind even if the provider never answers. */
internal class KeecoExportBatch(
    val total: Int, private val expiresAt: Long,
    private val wallTime: () -> Long = System::currentTimeMillis,
    private val elapsed: () -> Long = SystemClock::elapsedRealtime
) {
    init { require(total in 2..8 && expiresAt in 1..9007199254740991L) }

    // The host may not poll while DocumentsUI is in front. A clock rollback must not extend the grant.
    private val deadline = elapsed() + (expiresAt - wallTime()).coerceIn(0, 300000L)
    private var elapsedDeadline = false
    private var attempted = 0
    private var terminal: String? = null
    @Volatile var exported = 0
        private set

    @Synchronized fun expired(): Boolean {
        if (wallTime() >= expiresAt || elapsed() >= deadline) elapsedDeadline = true
        return elapsedDeadline
    }

    @Synchronized fun active() = terminal == null && exported < total && !expired()

    @Synchronized fun creating(index: Int) {
        check(active() && index == exported && index == attempted)
        attempted++
    }

    @Synchronized fun verified(index: Int) {
        check(active() && attempted == index + 1 && index == exported)
        exported++
    }

    @Synchronized fun settle(cancelled: Boolean = false): String {
        terminal?.let { return it }
        return when {
            exported == total -> "completed"
            attempted > 0 -> "file_export_incomplete"
            cancelled && !expired() -> "cancelled"
            else -> "failed"
        }.also { terminal = it }
    }

    fun write(bytes: KeecoChunkBuffer, offset: Int, size: Int, out: OutputStream) =
        chunks(bytes, offset, size) { data, length -> out.write(data, 0, length) }

    fun verify(bytes: KeecoChunkBuffer, offset: Int, size: Int, input: InputStream) {
        val actual = ByteArray(minOf(65536, size))
        try {
            chunks(bytes, offset, size) { expected, length ->
                var compared = 0
                while (compared < length) {
                    check(active())
                    val n = input.read(actual, 0, length - compared)
                    check(n > 0)
                    for (i in 0 until n) check(actual[i] == expected[compared + i])
                    compared += n
                }
            }
            check(active() && input.read() == -1)
        } finally { actual.fill(0) }
    }

    private fun chunks(bytes: KeecoChunkBuffer, offset: Int, size: Int, visit: (ByteArray, Int) -> Unit) {
        require(offset >= 0 && size in 1..(bytes.size() - offset))
        var position = 0
        while (position < size) {
            check(active())
            val chunk = bytes.copyChunk(offset + position, size - position)
            try {
                check(active())
                visit(chunk, chunk.size)
            } finally { chunk.fill(0) }
            position += chunk.size
        }
    }

    companion object {
        private val uuid = Regex(
            "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}" +
                "|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff"
        )
        fun validId(id: String) = uuid.matches(id.lowercase())

        fun key(name: String) = Normalizer.normalize(name, Normalizer.Form.NFC).lowercase()

        fun availableName(name: String, existing: Set<String>): String {
            if (key(name) !in existing) return name
            val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
            val stem = name.substring(0, dot)
            val extension = name.substring(dot)
            var suffix = 1
            while (true) {
                val candidate = "$stem ($suffix)$extension"
                if (key(candidate) !in existing) return candidate
                suffix++
            }
        }
    }
}
