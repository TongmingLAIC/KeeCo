package ac.cn.tlaic.keeco

import java.util.concurrent.atomic.AtomicReference

/** The review belongs to one continuously open TagTechnology handle. A rediscovery
 * invalidates it even when a second tag presents the same ID and NDEF message. */
internal class KeecoNdefWrite(bytes: ByteArray, private val authorized: () -> Boolean) {
    companion object {
        // Keep expiry distinct only when no write could have reached the tag.
        fun releaseStatus(status: String, code: String, attempted: Boolean): String = when {
            status == "failed" && code == "nfc_session_expired" && !attempted -> code
            status == "pending" && attempted -> "failed"
            else -> status
        }
    }

    interface Target {
        val id: ByteArray
        val connected: Boolean
        val writable: Boolean
        val capacity: Int
        fun connect()
        fun read(): ByteArray?
        fun write(message: ByteArray)
        fun close()
    }

    private enum class Phase { WAITING, READING, REVIEW, CHECKING, WRITING, STOPPED, UNVERIFIED }
    private val phase = AtomicReference(Phase.WAITING)
    private val message = bytes.copyOf().also { require(it.size in 1..65535) }
    private var id = byteArrayOf()
    private var prior: ByteArray? = null
    private var capacity = 0
    private var target: Target? = null
    val size get() = message.size
    val replaced get() = prior != null
    val interrupted get() = phase.get() != Phase.WRITING

    fun stop(): String {
        while (true) {
            val previous = phase.get()
            val uncertain = previous == Phase.WRITING || previous == Phase.UNVERIFIED
            if (phase.compareAndSet(previous, if (uncertain) Phase.UNVERIFIED else Phase.STOPPED))
                return if (uncertain) "nfc_unverified" else "nfc_changed"
        }
    }

    private fun refuse(code: String): Nothing = throw KeecoDeviceData.Refused(code)
    private fun checkLive(tag: Target) {
        if (phase.get() == Phase.STOPPED || phase.get() == Phase.UNVERIFIED || !tag.connected || !id.contentEquals(tag.id))
            refuse("nfc_changed")
        if (!authorized()) refuse("nfc_session_expired")
    }

    fun inspect(tag: Target): Int {
        if (!phase.compareAndSet(Phase.WAITING, Phase.READING)) refuse(stop())
        if (!authorized()) refuse("nfc_session_expired")
        target = tag
        id = tag.id.copyOf()
        if (id.isEmpty()) refuse("nfc_not_writable")
        tag.connect()
        checkLive(tag)
        if (!tag.writable) refuse("nfc_not_writable")
        capacity = tag.capacity
        if (capacity < size) refuse("nfc_capacity")
        prior = tag.read()?.copyOf()
        checkLive(tag)
        if (!phase.compareAndSet(Phase.READING, Phase.REVIEW)) refuse("nfc_changed")
        return capacity
    }

    fun confirm(writing: () -> Unit = {}) {
        if (!phase.compareAndSet(Phase.REVIEW, Phase.CHECKING)) refuse("nfc_changed")
        val tag = checkNotNull(target)
        checkLive(tag)
        if (!tag.writable || tag.capacity != capacity || !prior.contentEquals(tag.read())) refuse("nfc_changed")
        checkLive(tag)
        if (!phase.compareAndSet(Phase.CHECKING, Phase.WRITING)) refuse("nfc_changed")
        // Once the platform write starts, even an exception may mean the tag has changed.
        try {
            checkLive(tag)
            writing()
            checkLive(tag)
            tag.write(message)
            checkLive(tag)
            if (!message.contentEquals(tag.read())) refuse("nfc_unverified")
            checkLive(tag)
        } catch (_: Exception) {
            refuse("nfc_unverified")
        }
    }
}
