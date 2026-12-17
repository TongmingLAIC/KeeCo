package ac.cn.tlaic.keeco.trusted

import android.util.Base64
import java.io.Closeable
import java.io.EOFException
import java.net.SocketTimeoutException
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLParameters
import org.java_websocket.client.WebSocketClient
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.handshake.ServerHandshake
import org.java_websocket.protocols.Protocol

/** Bounded native WSS I/O. No account or speech-provider policy lives here. */
class TrustedSocket(private val sslFactory: javax.net.ssl.SSLSocketFactory? = null) {
    private class Job(val relayCandidate: Boolean) {
        lateinit var socket: WebSocketClient
        val events = mutableListOf<Map<String, Any?>>()
        val writes = mutableListOf<Pair<Int, Long>>()
        var terminal = false
        var bytes = 0
        var channelReady = false
        var relay: Relay? = null
    }
    internal class Relay(private val socket: WebSocketClient, private val release: () -> Unit) : Closeable {
        private val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
        private val frames = ArrayBlockingQueue<ByteArray>(65)
        private var received = 0
        private var sent = 0
        private var writes = 0
        @Volatile private var cancelled = false

        fun checkActive() {
            if (cancelled) throw EOFException()
            if (deadline - System.nanoTime() <= 0L) throw SocketTimeoutException()
        }
        fun offer(bytes: ByteArray): Boolean {
            received += bytes.size
            // Reserve one slot for EOF. Only the socket callback thread produces frames.
            return bytes.size in 1..65536 && received <= 2 * 1024 * 1024 &&
                frames.remainingCapacity() > 1 && frames.offer(bytes)
        }
        fun finish() { frames.offer(ByteArray(0)) }
        fun receive(): ByteArray {
            checkActive()
            val frame = frames.poll(deadline - System.nanoTime(), TimeUnit.NANOSECONDS) ?: throw SocketTimeoutException()
            if (frame.isEmpty() || cancelled) throw EOFException()
            return frame
        }
        fun send(bytes: ByteArray) {
            checkActive()
            sent += bytes.size
            check(bytes.size in 1..65536 && sent <= 2 * 1024 * 1024)
            if (writes == 8) {
                while (socket.hasBufferedData()) {
                    checkActive()
                    check(socket.isOpen)
                    Thread.sleep(2)
                }
                writes = 0
            }
            check(socket.isOpen)
            socket.send(bytes)
            writes++
        }
        fun cancel() {
            cancelled = true
            frames.clear()
            finish()
        }
        override fun close() { cancel(); release() }
    }
    private val jobs = mutableMapOf<Int, Job>()
    private var sequence = 0
    private var disposed = false
    private val limit = 1024 * 1024
    private val relayPath = Regex("/api/v1/device-relay/channel/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

    @Synchronized internal fun claimRelay(id: Int): Relay {
        val job = jobs[id] ?: error("closed")
        check(!disposed && !job.terminal && job.channelReady && job.socket.isOpen &&
            job.relay == null && job.events.isEmpty() && job.writes.isEmpty())
        return Relay(job.socket) { closeJob(id) }.also { job.relay = it }
    }
    private fun closeJob(id: Int) {
        val socket = synchronized(this) {
            val job = jobs.remove(id) ?: return
            job.relay?.cancel()
            if (job.terminal) return
            job.terminal = true
            job.socket
        }
        // Java-WebSocket may already be calling onClose from a different thread.
        socket.closeConnection(1000, "closed")
    }
    @Synchronized private fun binary(job: Job, bytes: ByteArray) {
        if (job.terminal) return
        val relay = job.relay
        if (relay != null) {
            if (!relay.offer(bytes)) { relay.cancel(); fail(job, "backpressure") }
        } else if (bytes.size > limit) fail(job, "too_large")
        else event(job, mapOf("kind" to "message", "binary" to true, "data" to Base64.encodeToString(bytes, Base64.NO_WRAP)), bytes.size)
    }
    @Synchronized private fun event(job: Job, value: Map<String, Any?>, bytes: Int = 0) {
        if (job.terminal) return
        if (job.relay != null) { job.relay?.cancel(); fail(job, "invalid"); return }
        if (job.events.size >= 32 || job.bytes + bytes > 2 * limit) { fail(job, "backpressure"); return }
        job.bytes += bytes; job.events.add(value)
    }
    @Synchronized private fun fail(job: Job, code: String) {
        if (job.terminal) return
        job.terminal = true; job.events.clear(); job.bytes = 0; job.writes.clear()
        job.relay?.finish()
        job.events.add(mapOf("kind" to "error", "code" to code))
        job.socket.closeConnection(1008, "transport failure")
    }
    fun call(operation: String, payload: String): String {
        return try { TrustedWire.write(mapOf("value" to dispatch(operation, payload))) }
        catch (_: Exception) { "{\"error\":\"invalid_or_unavailable\"}" }
    }
    private fun dispatch(operation: String, payload: String): Any? {
        require(payload.length <= 2 * limit)
        val data = TrustedWire.parseFacility(payload, 2 * limit) as? Map<*, *> ?: error("invalid")
        if (operation == "dispose") { close(); return null }
        if (operation == "close") { closeJob((data["id"] as? Number)?.toInt() ?: error("invalid")); return null }
        return operate(operation, data)
    }
    @Synchronized private fun operate(operation: String, data: Map<*, *>): Any? {
        check(!disposed)
        if (operation == "open") {
            check(jobs.size < 16)
            val raw = data["url"] as? String ?: error("invalid")
            val uri = URI(raw)
            require(raw.length <= 8192 && uri.scheme == "wss" && uri.host != null && uri.rawUserInfo == null && uri.fragment == null)
            val headers = (data["headers"] as? Map<*, *>)?.entries?.associate { (key, value) ->
                require(key is String && value is String && key.matches(Regex("^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$")) && value.length <= 8192 && !value.contains('\r') && !value.contains('\n'))
                require(key.lowercase() !in setOf("host", "cookie", "connection", "upgrade", "proxy-authorization", "content-length") && !key.lowercase().startsWith("sec-websocket-"))
                key to value
            } ?: emptyMap()
            require(headers.size <= 32 && headers.entries.sumOf { it.key.length + it.value.length } <= 32768)
            val protocols = (data["protocols"] as? List<*>)?.map { require(it is String && it.matches(Regex("^[A-Za-z0-9_.-]{1,100}$"))); it } ?: emptyList()
            require(protocols.size <= 4)
            val id = ++sequence; val job = Job(uri.rawQuery == null && relayPath.matches(uri.rawPath))
            job.socket = object : WebSocketClient(uri, Draft_6455(emptyList(), (protocols.ifEmpty { listOf("") }).map { Protocol(it) }, limit), headers, 15000) {
                override fun onSetSSLParameters(parameters: SSLParameters) { parameters.endpointIdentificationAlgorithm = "HTTPS" }
                override fun onOpen(handshake: ServerHandshake) { event(job, mapOf("kind" to "ready", "protocol" to handshake.getFieldValue("Sec-WebSocket-Protocol"))) }
                override fun onMessage(message: String) { val size = message.toByteArray().size; if (size > limit) fail(job, "too_large") else event(job, mapOf("kind" to "message", "binary" to false, "data" to message), size) }
                override fun onMessage(message: ByteBuffer) { val bytes = ByteArray(message.remaining()); message.get(bytes); binary(job, bytes) }
                override fun onClose(code: Int, reason: String, remote: Boolean) { synchronized(this@TrustedSocket) {
                    if (!job.terminal) {
                        job.relay?.finish() ?: event(job, mapOf("kind" to if (code == 1000 || code == 1005) "closed" else "error", "code" to "closed"))
                        job.terminal = true
                    }
                } }
                override fun onError(error: Exception) { fail(job, "network") }
            }
            sslFactory?.let { job.socket.setSocketFactory(it) }
            job.socket.connectionLostTimeout = 30
            jobs[id] = job; job.socket.connect(); return id
        }
        val id = (data["id"] as? Number)?.toInt() ?: error("invalid")
        val job = jobs[id] ?: error("closed")
        check(job.relay == null)
        if (operation == "poll") {
            if (!job.terminal && job.writes.isNotEmpty()) {
                if (System.currentTimeMillis() - job.writes.first().second > 15000) fail(job, "timeout")
                else if (!job.socket.hasBufferedData()) { job.writes.forEach { event(job, mapOf("kind" to "written", "writeId" to it.first)) }; job.writes.clear() }
            }
            val result = job.events.toList(); job.events.clear(); job.bytes = 0
            if (job.relayCandidate && result.any { it["kind"] == "message" }) {
                val first = result.filter { it["kind"] == "message" }.singleOrNull()
                val data = first?.get("data") as? String
                job.channelReady = !job.channelReady && first?.get("binary") == false && data != null &&
                    runCatching {
                        val ready = TrustedWire.parseFacility(data, 256) as? Map<*, *>
                        ready?.size == 2 && ready["type"] == "channel-ready" && ready["version"] == 1L
                    }.getOrDefault(false)
            }
            if (job.terminal) jobs.remove(id)
            return result
        }
        if (operation == "send") {
            check(!job.terminal && job.socket.isOpen && job.writes.size < 16)
            val writeId = (data["writeId"] as? Number)?.toInt() ?: error("invalid")
            val value = data["data"] as? String ?: error("invalid")
            val binary = data["binary"] == true
            val bytes = if (binary) Base64.decode(value, Base64.NO_WRAP) else value.toByteArray(Charsets.UTF_8)
            require(bytes.size <= 131072)
            if (job.socket.hasBufferedData() && job.writes.size >= 8) error("backpressure")
            if (binary) job.socket.send(bytes) else job.socket.send(value)
            job.writes.add(writeId to System.currentTimeMillis()); return null
        }
        error("invalid")
    }
    fun close() {
        val ids = synchronized(this) { disposed = true; jobs.keys.toList() }
        ids.forEach { closeJob(it) }
    }
}
