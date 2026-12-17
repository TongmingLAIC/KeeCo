package ac.cn.tlaic.keeco.trusted

import java.io.InputStream
import java.nio.ByteBuffer
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLEngineResult.HandshakeStatus
import javax.net.ssl.SSLEngineResult.Status
import javax.net.ssl.SSLSession

/** A single client request over an exclusively owned relay job. Only TLS records reach the relay. */
internal class PeerRelayTlsStream(
    private val engine: SSLEngine,
    private val relay: TrustedSocket.Relay
) : InputStream() {
    // A WS message may finish a partial TLS record and contain several more records.
    private val incoming = ByteBuffer.allocate(65536 + 32768).apply { limit(0) }
    private val outgoing = ByteBuffer.allocate(32768)
    private val clear = ByteBuffer.allocate(32768).apply { limit(0) }
    private val empty = ByteBuffer.allocate(0)

    fun handshake(): SSLSession {
        engine.useClientMode = true
        engine.enabledProtocols = arrayOf("TLSv1.3")
        engine.beginHandshake()
        driveHandshake()
        val session = engine.session
        check(!engine.isInboundDone && !engine.isOutboundDone && session.protocol == "TLSv1.3")
        check(session.localCertificates?.size == 1 && session.peerCertificates.size == 1)
        return session
    }

    private fun driveHandshake() {
        while (true) {
            relay.checkActive()
            when (val status = engine.handshakeStatus) {
                HandshakeStatus.FINISHED, HandshakeStatus.NOT_HANDSHAKING -> return
                HandshakeStatus.NEED_TASK -> checkNotNull(engine.delegatedTask).run()
                HandshakeStatus.NEED_WRAP -> wrap(empty)
                else -> {
                    check(status == HandshakeStatus.NEED_UNWRAP || status.name == "NEED_UNWRAP_AGAIN")
                    unwrap()
                    check(!clear.hasRemaining() && !engine.isInboundDone)
                }
            }
        }
    }

    private fun wrap(source: ByteBuffer) {
        relay.checkActive()
        outgoing.clear()
        val previous = engine.handshakeStatus
        val result = engine.wrap(source, outgoing)
        check(result.status == Status.OK)
        check(result.bytesConsumed() > 0 || result.bytesProduced() > 0 || previous != result.handshakeStatus)
        if (outgoing.position() > 0) relay.send(outgoing.array().copyOf(outgoing.position()))
    }

    fun write(bytes: ByteArray) {
        val source = ByteBuffer.wrap(bytes)
        while (source.hasRemaining()) {
            driveHandshake()
            wrap(source)
        }
    }

    private fun unwrap() {
        relay.checkActive()
        clear.clear()
        val previous = engine.handshakeStatus
        if (!incoming.hasRemaining() && previous.name != "NEED_UNWRAP_AGAIN") receive()
        val result = engine.unwrap(incoming, clear)
        clear.flip()
        when (result.status) {
            Status.BUFFER_UNDERFLOW -> if (!clear.hasRemaining()) receive()
            Status.OK -> check(result.bytesConsumed() > 0 || result.bytesProduced() > 0 ||
                previous != result.handshakeStatus)
            Status.CLOSED -> check(engine.isInboundDone)
            else -> error("TLS record too large")
        }
    }

    private fun receive() {
        check(incoming.remaining() < 32768)
        incoming.compact()
        incoming.put(relay.receive())
        incoming.flip()
    }

    override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        while (!clear.hasRemaining()) {
            if (engine.isInboundDone) return -1
            driveHandshake()
            unwrap()
        }
        val count = minOf(length, clear.remaining())
        clear.get(bytes, offset, count)
        return count
    }

    override fun read(): Int {
        val one = ByteArray(1)
        return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 255
    }
}
