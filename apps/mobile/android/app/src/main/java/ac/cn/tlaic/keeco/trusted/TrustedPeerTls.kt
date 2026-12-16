package ac.cn.tlaic.keeco.trusted

import android.os.Build
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URI
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.util.Date
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager
import javax.security.auth.x500.X500Principal

/** OS-only transport for the trusted plugin core. Never reachable from the WebView bridge. */
internal class TrustedPeerTls(
    private val appContext: android.content.Context? = null,
    private val relaySockets: TrustedSocket? = null,
    private val failureObserver: ((Exception) -> Unit)? = null
) : AutoCloseable {
    private class Refusal(val code: String, val status: Int = 403) : Exception(code)
    private val ids = AtomicLong(0)
    private val workers = ThreadPoolExecutor(4, 4, 30, TimeUnit.SECONDS, ArrayBlockingQueue(16))
    private val events = ArrayBlockingQueue<JSONObject>(64)
    private val sockets = ConcurrentHashMap<Long, Closeable>()
    private val listeners = ConcurrentHashMap<Long, SSLServerSocket>()
    private val replies = ConcurrentHashMap<Long, CompletableFuture<JSONObject>>()
    private val incomingOwners = ConcurrentHashMap<Long, Long>()
    private val scans = ConcurrentHashMap<Long, NsdDiscovery>()
    private data class Rate(val since: Long, var count: Int)
    private val rates = mutableMapOf<String, Rate>()
    @Volatile private var closed = false
    private val devicePattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

    fun call(operation: String, raw: String): String {
        return try {
            if (raw.toByteArray(Charsets.UTF_8).size > 1_100_000) throw Refusal("peer_request_too_large", 413)
            if (Build.VERSION.SDK_INT < 29 || (closed && operation != "close")) throw Refusal("peer_transport_unavailable", 503)
            val input = JSONObject(raw)
            val value: Any = when (operation) {
                "capabilities" -> JSONObject().put("relayTls", relaySockets != null)
                "addresses" -> addresses()
                "certificate-create" -> createCertificate(input.getString("deviceId"))
                "certificate-read" -> certificateView(readCertificate(input.getString("certificate"), input.optLong("now", System.currentTimeMillis())))
                "listen" -> listen(input)
                "request" -> request(input)
                "request-channel" -> request(input, viaRelay = true)
                "poll" -> JSONArray().also { result -> repeat(16) { events.poll()?.let { result.put(it) } } }
                "respond" -> { replies.remove(input.getLong("id"))?.complete(input); true }
                "cancel" -> { sockets.remove(input.getLong("id"))?.close(); true }
                "stop" -> { stop(input.getLong("id")); true }
                "discovery-start" -> discoveryStart(input)
                "discovery-stop" -> { discoveryStop(input.optLong("scanId")); true }
                "accept-channel" -> throw Refusal("peer_transport_unavailable", 503)
                "close" -> { close(); true }
                else -> throw Refusal("peer_request_invalid", 400)
            }
            JSONObject().put("value", value).toString()
        } catch (error: Exception) {
            val failure = error as? Refusal
            JSONObject().put("error", JSONObject().put("code", failure?.code ?: "peer_transport_unavailable").put("status", failure?.status ?: 503)).toString()
        }
    }

    private fun addresses(): JSONArray {
        val result = JSONArray()
        for (network in NetworkInterface.getNetworkInterfaces().toList()) {
            if (!network.isUp) continue
            for (binding in network.interfaceAddresses) {
                val address = binding.address as? Inet4Address ?: continue
                val internal = network.isLoopback || address.isLoopbackAddress
                // mDNS browsing exists on this host; the flag is now truthful.
                val discoveryAvailable = !internal && appContext != null &&
                    NsdDiscovery.selectedNetwork(appContext, network.name, address.hostAddress ?: "") != null
                result.put(JSONObject().put("interfaceName", network.name).put("address", address.hostAddress)
                    .put("family", "IPv4").put("cidr", "${address.hostAddress}/${binding.networkPrefixLength}")
                    .put("internal", internal).put("discoveryAvailable", discoveryAvailable))
            }
        }
        return result
    }

    /** Bounded Bonjour browse on _keeco._tcp; candidates never carry identity. */
    private fun discoveryStart(input: JSONObject): JSONObject {
        val context = appContext ?: throw Refusal("discovery_unavailable", 503)
        val manager = context.getSystemService(android.content.Context.NSD_SERVICE)
            as? android.net.nsd.NsdManager ?: throw Refusal("discovery_unavailable", 503)
        val interfaceName = input.getString("interfaceName")
        val address = input.getString("address")
        // The requested interface must exist and be a bound non-internal IPv4 address.
        val selected = addresses().let { result ->
            (0 until result.length()).map { result.getJSONObject(it) }.firstOrNull {
                it.getString("interfaceName") == interfaceName && it.getString("address") == address &&
                    !it.getBoolean("internal") && it.getBoolean("discoveryAvailable")
            }
        } ?: throw Refusal("discovery_interface_unavailable", 503)
        if (scans.size >= 2) throw Refusal("discovery_busy", 409)
        val scanId = ids.incrementAndGet()
        val network = NsdDiscovery.selectedNetwork(context, selected.getString("interfaceName"), address)
            ?: throw Refusal("discovery_interface_unavailable", 503)
        val discovery = NsdDiscovery(manager, interfaceName, network, address, context) { event ->
            event.put("scanId", scanId)
            if (!events.offer(event)) discoveryStop(scanId)
        }
        scans[scanId] = discovery
        discovery.start()
        return JSONObject().put("scanId", scanId)
    }

    private fun discoveryStop(scanId: Long) {
        scans.remove(scanId)?.cancel()
    }

    private fun ip(value: String): InetAddress {
        if (!Regex("(0|[1-9][0-9]{0,2})(\\.(0|[1-9][0-9]{0,2})){3}").matches(value) || value.split('.').any { it.toInt() > 255 }) throw Refusal("peer_endpoint_invalid", 400)
        return InetAddress.getByAddress(value.split('.').map { it.toInt().toByte() }.toByteArray())
    }

    private fun fingerprint(cert: X509Certificate) = MessageDigest.getInstance("SHA-256").digest(cert.encoded).joinToString("") { "%02x".format(it) }
    private fun pem(cert: X509Certificate) = "-----BEGIN CERTIFICATE-----\n" + Base64.encodeToString(cert.encoded, Base64.NO_WRAP).chunked(64).joinToString("\n") + "\n-----END CERTIFICATE-----\n"
    private fun certificateView(cert: X509Certificate) = JSONObject().put("deviceId", cert.subjectX500Principal.name.removePrefix("CN=")).put("certificate", pem(cert)).put("fingerprint", fingerprint(cert))
    private fun readCertificate(value: String, now: Long = System.currentTimeMillis()): X509Certificate {
        if (value.length > 16384) throw Refusal("peer_certificate_invalid")
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(value.byteInputStream()) as X509Certificate
        val subject = cert.subjectX500Principal.name
        val publicKey = cert.publicKey as? ECPublicKey ?: throw Refusal("peer_certificate_invalid")
        val expected = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)
        if (!subject.startsWith("CN=") || !devicePattern.matches(subject.removePrefix("CN=")) || cert.issuerX500Principal != cert.subjectX500Principal || cert.basicConstraints != -1 || publicKey.params.curve != expected.curve || publicKey.params.generator != expected.generator || publicKey.params.order != expected.order || publicKey.params.cofactor != expected.cofactor) throw Refusal("peer_certificate_invalid")
        cert.checkValidity(Date(now)); cert.verify(cert.publicKey)
        return cert
    }

    private fun createCertificate(deviceId: String): JSONObject {
        if (!devicePattern.matches(deviceId)) throw Refusal("peer_request_invalid", 400)
        val alias = "keeco.peer.$deviceId"
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(alias)) {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    // Conscrypt signs TLS-generated digests through NONEwithECDSA; TLS remains 1.3.
                    .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE)
                    .setCertificateSubject(X500Principal("CN=$deviceId"))
                    .setCertificateSerialNumber(BigInteger.ONE)
                    .setCertificateNotBefore(Date(System.currentTimeMillis() - 60_000))
                    .setCertificateNotAfter(Date(System.currentTimeMillis() + 365L * 86400_000))
                    .setUserAuthenticationRequired(false).build())
                generateKeyPair()
            }
        }
        val cert = store.getCertificate(alias) as X509Certificate
        readCertificate(pem(cert))
        // Opaque handle, sealed by the original identity owner's AAD secret store.
        return certificateView(cert).put("privateKey", alias)
    }

    private fun context(input: JSONObject, expectedPeer: String?): SSLContext {
        val alias = input.getString("privateKey")
        val cert = readCertificate(input.getString("certificate"))
        if (alias != "keeco.peer.${cert.subjectX500Principal.name.removePrefix("CN=")}") throw Refusal("peer_certificate_invalid")
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val key = store.getKey(alias, null) as? PrivateKey ?: throw Refusal("peer_local_unavailable", 503)
        if (fingerprint(store.getCertificate(alias) as X509Certificate) != fingerprint(cert)) throw Refusal("peer_certificate_mismatch")
        val manager = object : X509ExtendedKeyManager() {
            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf(alias)
            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf(alias)
            override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String = alias
            override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String = alias
            override fun chooseEngineClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?): String = alias
            override fun chooseEngineServerAlias(keyType: String?, issuers: Array<out Principal>?, engine: SSLEngine?): String = alias
            override fun getCertificateChain(requested: String?): Array<X509Certificate> = arrayOf(cert)
            override fun getPrivateKey(requested: String?): PrivateKey = key
        }
        val trust = object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            private fun check(chain: Array<out X509Certificate>?) {
                if (chain?.size != 1) throw Refusal("peer_certificate_invalid")
                val peer = readCertificate(pem(chain[0]))
                if (expectedPeer != null && fingerprint(peer) != expectedPeer) throw Refusal("peer_certificate_mismatch")
            }
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = check(chain)
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = check(chain)
        }
        return SSLContext.getInstance("TLSv1.3").apply { init(arrayOf(manager), arrayOf(trust), null) }
    }

    private fun emit(event: JSONObject) {
        if (!closed && !events.offer(event)) throw Refusal("peer_rate_limited", 429)
    }
    private fun request(input: JSONObject, viaRelay: Boolean = false): Long {
        if (sockets.size >= 16) throw Refusal("peer_rate_limited", 429)
        val endpoint = URI(input.getString("endpoint"))
        if (endpoint.scheme != "https" || endpoint.port !in 1..65535 || endpoint.rawUserInfo != null || !endpoint.rawPath.isNullOrEmpty() || endpoint.rawQuery != null || endpoint.rawFragment != null) throw Refusal("peer_endpoint_invalid", 400)
        val remote = ip(endpoint.host)
        val path = input.getString("path")
        if (!Regex("/v1/[a-z/]+").matches(path)) throw Refusal("peer_request_invalid", 400)
        val payload = input.get("body").toString().toByteArray(Charsets.UTF_8)
        if (payload.size > (if (path == "/v1/sessions/attachments") 393216 else 32768)) throw Refusal("peer_request_too_large", 413)
        val expected = if (input.has("peerCertificate")) {
            val pin = fingerprint(readCertificate(input.getString("peerCertificate")))
            if (input.has("peerFingerprint") && input.getString("peerFingerprint") != pin) throw Refusal("peer_certificate_mismatch")
            pin
        } else {
            val pin = input.optString("peerFingerprint", "")
            if (!Regex("[a-f0-9]{64}").matches(pin)) throw Refusal("peer_certificate_required", 400)
            pin
        }
        val token = input.optString("token", "")
        if (token.isNotEmpty() && !Regex("[A-Za-z0-9_-]{43}").matches(token)) throw Refusal("peer_request_invalid", 400)
        val headers = "POST $path HTTP/1.1\r\nHost: ${endpoint.host}:${endpoint.port}\r\nContent-Type: application/json\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n" + (if (token.isEmpty()) "" else "Authorization: Bearer $token\r\n") + "\r\n"
        val request = headers.toByteArray(Charsets.US_ASCII) + payload
        val limit = minOf(input.optInt("responseLimit", 65536), if (path.startsWith("/v1/sessions/")) 196608 else 65536)
        val context = context(input, expected)
        if (viaRelay) {
            val socketId = input.getLong("socketId")
            if (socketId !in 1L..Int.MAX_VALUE.toLong()) throw Refusal("peer_request_invalid", 400)
            val relay = relaySockets?.claimRelay(socketId.toInt()) ?: throw Refusal("peer_transport_unavailable", 503)
            return submit(relay) {
                val stream = PeerRelayTlsStream(context.createSSLEngine(), relay)
                val session = stream.handshake()
                if (fingerprint(session.peerCertificates.single() as X509Certificate) != expected)
                    throw Refusal("peer_certificate_mismatch")
                stream.write(request)
                response(stream, limit)
            }
        }
        val socket = context.socketFactory.createSocket() as SSLSocket
        return submit(socket) {
            socket.soTimeout = 5000; socket.enabledProtocols = arrayOf("TLSv1.3")
            if (input.has("localAddress")) socket.bind(InetSocketAddress(ip(input.getString("localAddress")), 0))
            socket.connect(InetSocketAddress(remote, endpoint.port), 5000); socket.startHandshake()
            if (socket.session.protocol != "TLSv1.3") throw Refusal("peer_certificate_invalid")
            socket.outputStream.write(request); socket.outputStream.flush()
            response(socket.inputStream, limit)
        }
    }

    private fun response(input: InputStream, limit: Int): Any {
        val stream = BufferedInputStream(input)
        val status = line(stream).split(' ').getOrNull(1)?.toIntOrNull() ?: throw Refusal("peer_response_invalid", 502)
        val responseHeaders = headers(stream)
        if (responseHeaders["content-type"]?.startsWith("application/json") != true) throw Refusal("peer_response_invalid", 502)
        val bytes = body(stream, responseHeaders, limit)
        val value = org.json.JSONTokener(bytes.toString(Charsets.UTF_8)).nextValue()
        if (status != 200) {
            val code = (value as? JSONObject)?.optJSONObject("error")?.optString("code")
            throw Refusal(if (code != null && Regex("peer_[a-z_]{1,60}").matches(code)) code else "peer_remote_rejected", status)
        }
        return value
    }

    private fun submit(socket: Closeable, exchange: () -> Any): Long {
        val id = ids.incrementAndGet(); sockets[id] = socket
        try { workers.execute {
            try {
                if (!sockets.containsKey(id)) return@execute
                val value = exchange()
                if (sockets.containsKey(id)) emit(JSONObject().put("kind", "result").put("id", id).put("value", value))
            } catch (error: Exception) {
                if (!sockets.containsKey(id)) return@execute
                failureObserver?.invoke(error)
                val failure = error as? Refusal
                emit(JSONObject().put("kind", "error").put("id", id).put("code", failure?.code ?: "peer_tls_connection_failed").put("status", failure?.status ?: 503))
            } finally { sockets.remove(id); socket.close() }
        } } catch (error: Exception) { sockets.remove(id); socket.close(); throw Refusal("peer_rate_limited", 429) }
        return id
    }

    private fun listen(input: JSONObject): JSONObject {
        if (listeners.size >= 2) throw Refusal("peer_rate_limited", 429)
        val tlsInput = JSONObject().put("certificate", input.getJSONObject("device").getString("certificate")).put("privateKey", input.getString("privateKey"))
        val server = context(tlsInput, null).serverSocketFactory.createServerSocket() as SSLServerSocket
        server.enabledProtocols = arrayOf("TLSv1.3"); server.needClientAuth = true
        server.bind(InetSocketAddress(ip(input.getString("address")), input.getInt("port")), 16)
        val listenerId = ids.incrementAndGet(); listeners[listenerId] = server
        Thread({
            while (!closed && !server.isClosed) {
                val socket = try { server.accept() as SSLSocket } catch (_: Exception) { break }
                val id = ids.incrementAndGet()
                if (sockets.size >= 16) { socket.close(); continue }
                sockets[id] = socket
                incomingOwners[id] = listenerId
                if (!listeners.containsKey(listenerId)) { incomingOwners.remove(id); sockets.remove(id); socket.close(); continue }
                try { workers.execute { incoming(listenerId, id, socket) } }
                catch (_: Exception) { incomingOwners.remove(id); sockets.remove(id); socket.close() }
            }
        }, "keeco-peer-listener").apply { isDaemon = true; start() }
        return JSONObject().put("id", listenerId).put("port", server.localPort)
    }

    private fun incoming(listenerId: Long, id: Long, socket: SSLSocket) {
        try {
            socket.use {
                socket.soTimeout = 5000; socket.startHandshake()
                if (socket.session.protocol != "TLSv1.3") throw Refusal("peer_certificate_invalid")
                val cert = readCertificate(pem(socket.session.peerCertificates[0] as X509Certificate))
                val stream = BufferedInputStream(socket.inputStream)
                val first = line(stream).split(' ')
                val header = headers(stream)
                if (first.size != 3 || first[0] != "POST" || !Regex("/v1/[a-z/]+").matches(first[1]) || header.containsKey("origin") || header["content-type"] != "application/json" || header.containsKey("transfer-encoding")) throw Refusal("peer_request_invalid", 400)
                val sessionRequest = first[1] == "/v1/sessions/request"
                synchronized(rates) {
                    val now = SystemClock.elapsedRealtime()
                    rates.entries.removeAll { now - it.value.since >= 60_000 }
                    val key = fingerprint(cert) + if (sessionRequest) ":session" else ":control"
                    val rate = rates[key] ?: Rate(now, 0)
                    if (++rate.count > (if (sessionRequest) 180 else 60) || (!rates.containsKey(key) && rates.size >= 128)) throw Refusal("peer_rate_limited", 429)
                    rates[key] = rate
                }
                val length = header["content-length"]?.toIntOrNull() ?: throw Refusal("peer_request_invalid", 400)
                if (length !in 1..32768) throw Refusal("peer_request_too_large", 413)
                val payload = JSONObject(exact(stream, length).toString(Charsets.UTF_8))
                val auth = header["authorization"] ?: ""
                if (auth.isNotEmpty() && !Regex("Bearer [A-Za-z0-9_-]{43}").matches(auth)) throw Refusal("peer_request_invalid", 400)
                val reply = CompletableFuture<JSONObject>(); replies[id] = reply
                emit(JSONObject().put("kind", "incoming").put("id", id).put("listenerId", listenerId).put("path", first[1]).put("body", payload).put("peer", certificateView(cert)).put("remoteAddress", socket.inetAddress.hostAddress).put("token", if (auth.isEmpty()) JSONObject.NULL else auth.removePrefix("Bearer ")))
                val result = reply.get(5, TimeUnit.SECONDS)
                val bytes = result.get("value").toString().toByteArray(Charsets.UTF_8)
                if (bytes.size > 196608) throw Refusal("peer_response_too_large", 413)
                val status = result.getInt("status")
                socket.outputStream.write("HTTP/1.1 $status Result\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                socket.outputStream.write(bytes); socket.outputStream.flush()
            }
        } catch (error: Exception) { failureObserver?.invoke(error) }
        finally { incomingOwners.remove(id); replies.remove(id)?.cancel(false); sockets.remove(id); socket.close() }
    }

    private fun stop(listenerId: Long) {
        listeners.remove(listenerId)?.close()
        incomingOwners.entries.filter { it.value == listenerId }.forEach { (id, _) ->
            replies.remove(id)?.cancel(false)
            sockets.remove(id)?.close()
            incomingOwners.remove(id)
        }
    }

    private fun line(stream: BufferedInputStream): String {
        val bytes = ByteArrayOutputStream()
        while (bytes.size() <= 8192) {
            val value = stream.read(); if (value < 0) throw Refusal("peer_response_invalid", 502)
            if (value == 10) {
                val data = bytes.toByteArray()
                if (data.isEmpty() || data.last() != 13.toByte()) throw Refusal("peer_response_invalid", 502)
                return data.copyOf(data.size - 1).toString(Charsets.US_ASCII)
            }
            bytes.write(value)
        }
        throw Refusal("peer_response_too_large", 413)
    }
    private fun headers(stream: BufferedInputStream): Map<String, String> {
        val result = mutableMapOf<String, String>(); var size = 0
        repeat(64) {
            val row = line(stream); size += row.length
            if (size > 8192) throw Refusal("peer_response_too_large", 413)
            if (row.isEmpty()) return result
            val colon = row.indexOf(':'); if (colon <= 0) throw Refusal("peer_response_invalid", 502)
            val key = row.substring(0, colon).lowercase()
            if (result.put(key, row.substring(colon + 1).trim()) != null) throw Refusal("peer_response_invalid", 502)
        }
        throw Refusal("peer_response_too_large", 413)
    }
    private fun exact(stream: BufferedInputStream, length: Int): ByteArray {
        val bytes = ByteArray(length); var offset = 0
        while (offset < length) { val n = stream.read(bytes, offset, length - offset); if (n < 0) throw Refusal("peer_response_invalid", 502); offset += n }
        return bytes
    }
    private fun body(stream: BufferedInputStream, headers: Map<String, String>, limit: Int): ByteArray {
        if (limit !in 1..196608) throw Refusal("peer_response_too_large", 413)
        val output = ByteArrayOutputStream()
        if (headers["transfer-encoding"] == "chunked" && !headers.containsKey("content-length")) {
            while (true) {
                val size = line(stream).toIntOrNull(16) ?: throw Refusal("peer_response_invalid", 502)
                if (size < 0 || size > limit - output.size()) throw Refusal("peer_response_too_large", 413)
                if (size == 0) { if (line(stream).isNotEmpty()) throw Refusal("peer_response_invalid", 502); return output.toByteArray() }
                output.write(exact(stream, size)); if (line(stream).isNotEmpty()) throw Refusal("peer_response_invalid", 502)
            }
        }
        if (headers.containsKey("transfer-encoding")) throw Refusal("peer_response_invalid", 502)
        val length = headers["content-length"]?.toIntOrNull()
        if (length != null) { if (length !in 0..limit) throw Refusal("peer_response_too_large", 413); return exact(stream, length) }
        val chunk = ByteArray(4096)
        while (true) { val n = stream.read(chunk); if (n < 0) return output.toByteArray(); if (output.size() + n > limit) throw Refusal("peer_response_too_large", 413); output.write(chunk, 0, n) }
    }
    override fun close() {
        if (closed) return; closed = true
        listeners.values.forEach { try { it.close() } catch (_: Exception) {} }; listeners.clear()
        scans.values.forEach { try { it.cancel() } catch (_: Exception) {} }; scans.clear()
        sockets.values.forEach { try { it.close() } catch (_: Exception) {} }; sockets.clear()
        replies.values.forEach { it.cancel(false) }; replies.clear(); events.clear(); workers.shutdownNow()
        incomingOwners.clear(); synchronized(rates) { rates.clear() }
    }
}
