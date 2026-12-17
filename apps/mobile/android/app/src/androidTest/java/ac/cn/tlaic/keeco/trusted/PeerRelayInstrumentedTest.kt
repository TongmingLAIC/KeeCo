package ac.cn.tlaic.keeco.trusted

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.DefaultSSLWebSocketServerFactory
import org.java_websocket.server.WebSocketServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class PeerRelayInstrumentedTest {
    private fun loopbackContexts(): Pair<SSLContext, SSLContext> {
        val context = InstrumentationRegistry.getInstrumentation().context
        fun der(name: String): ByteArray {
            val resource = context.resources.getIdentifier(name, "raw", context.packageName)
            val pem = context.resources.openRawResource(resource).bufferedReader().use { it.readText() }
            return Base64.decode(pem.lineSequence().filterNot { it.startsWith("-----") }.joinToString(""), Base64.DEFAULT)
        }
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(der("keeco_test_tls_cert").inputStream())
        val key = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(der("keeco_test_tls_key")))
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setKeyEntry("test", key, CharArray(0), arrayOf(cert))
            setCertificateEntry("trusted", cert)
        }
        val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store, CharArray(0)) }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        return SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) } to
            SSLContext.getInstance("TLS").apply { init(null, trust.trustManagers, null) }
    }

    private class Relay : WebSocketServer(InetSocketAddress("127.0.0.1", 0), 1) {
        val started = CountDownLatch(1)
        val held = CountDownLatch(1)
        val cancelled = CountDownLatch(1)
        @Volatile var hold = false
        @Volatile private var heldConnection: WebSocket? = null
        var targetPort = 0
        val connections = ConcurrentHashMap<WebSocket, Socket>()
        override fun onStart() { started.countDown() }
        override fun onOpen(conn: WebSocket, handshake: ClientHandshake) {
            val target = Socket("127.0.0.1", targetPort)
            connections[conn] = target
            conn.send("""{"version":1,"type":"channel-ready"}""")
            thread(isDaemon = true) {
                try {
                    val buffer = ByteArray(16384)
                    while (conn.isOpen) {
                        val n = target.getInputStream().read(buffer)
                        if (n < 0) break
                        // A record header can be split across independent binary messages.
                        if (n > 3) conn.send(buffer.copyOf(3))
                        conn.send(buffer.copyOfRange(if (n > 3) 3 else 0, n))
                    }
                } catch (_: Exception) {
                } finally { target.close(); conn.close() }
            }
        }
        override fun onMessage(conn: WebSocket, bytes: ByteBuffer) {
            if (hold) { heldConnection = conn; held.countDown(); return }
            val data = ByteArray(bytes.remaining())
            bytes.get(data)
            connections.getValue(conn).getOutputStream().write(data)
        }
        override fun onMessage(conn: WebSocket, message: String) { conn.close() }
        override fun onClose(conn: WebSocket, code: Int, reason: String, remote: Boolean) {
            connections.remove(conn)?.close()
            if (conn === heldConnection) cancelled.countDown()
        }
        override fun onError(conn: WebSocket?, ex: Exception) { conn?.close() }
    }

    @Test fun requestChannelUsesTheExistingWssJobForMutualTlsAndRejectsWrongPin() {
        val (server, client) = loopbackContexts()
        val relay = Relay()
        val sockets = TrustedSocket(client.socketFactory)
        val sender = TrustedPeerTls(relaySockets = sockets)
        val receiver = TrustedPeerTls()
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val aliases = mutableListOf<String>()
        fun call(peer: TrustedPeerTls, op: String, input: JSONObject = JSONObject()): Any =
            JSONObject(peer.call(op, input.toString())).get("value")
        fun identity(id: String): JSONObject {
            assertFalse(store.containsAlias("keeco.peer.$id"))
            val device = call(sender, "certificate-create", JSONObject().put("deviceId", id)) as JSONObject
            aliases.add(device.getString("privateKey"))
            return device
        }
        fun channel(): Int {
            val url = "wss://127.0.0.1:${relay.port}/api/v1/device-relay/channel/019a1710-4450-7611-91ee-3f37095a6a18"
            val id = JSONObject(sockets.call("open", JSONObject().put("url", url).toString())).getInt("value")
            assertTrue(runCatching { sockets.claimRelay(id) }.isFailure)
            repeat(500) {
                val events = JSONObject(sockets.call("poll", """{"id":$id}""")).getJSONArray("value")
                for (i in 0 until events.length()) if (events.getJSONObject(i).optString("kind") == "message") return id
                Thread.sleep(10)
            }
            error("Relay did not become ready")
        }
        fun next(peer: TrustedPeerTls): JSONObject {
            repeat(500) {
                val events = call(peer, "poll") as JSONArray
                if (events.length() > 0) return events.getJSONObject(0)
                Thread.sleep(10)
            }
            error("Missing peer event")
        }
        try {
            val local = identity("019a1710-4450-7611-91ee-3f37095a6a11")
            val remote = identity("019a1710-4450-7611-91ee-3f37095a6a12")
            assertTrue((call(sender, "capabilities") as JSONObject).getBoolean("relayTls"))
            assertFalse((call(receiver, "capabilities") as JSONObject).getBoolean("relayTls"))
            val listener = call(receiver, "listen", JSONObject().put("device", remote)
                .put("privateKey", remote.getString("privateKey")).put("address", "127.0.0.1").put("port", 0)) as JSONObject
            relay.targetPort = listener.getInt("port")
            relay.setWebSocketFactory(DefaultSSLWebSocketServerFactory(server))
            relay.start()
            assertTrue(relay.started.await(5, TimeUnit.SECONDS))
            val token = "A".repeat(43)
            fun send(path: String, pin: JSONObject, responseLimit: Int = 65536): Long {
                val id = channel()
                val key = if (path.startsWith("/v1/pair/")) "fingerprint" else "certificate"
                val request = call(sender, "request-channel", JSONObject().put("socketId", id).put("endpoint", "https://127.0.0.1:1")
                    .put("certificate", local.getString("certificate")).put("privateKey", local.getString("privateKey"))
                    .put(if (key == "fingerprint") "peerFingerprint" else "peerCertificate", pin.getString(key))
                    .put("responseLimit", responseLimit)
                    .put("path", path).put("token", token).put("body", JSONObject().put("text", "x".repeat(20000))))
                assertTrue(JSONObject(sockets.call("poll", """{"id":$id}""")).has("error"))
                return (request as Number).toLong()
            }
            for (path in listOf("/v1/pair/request", "/v1/transports/network", "/v1/transports/renew")) {
                send(path, remote)
                val incoming = next(receiver)
                assertEquals(local.getString("deviceId"), incoming.getJSONObject("peer").getString("deviceId"))
                assertEquals(path, incoming.getString("path"))
                assertEquals(token, incoming.getString("token"))
                assertEquals(20000, incoming.getJSONObject("body").getString("text").length)
                call(receiver, "respond", JSONObject().put("id", incoming.getLong("id")).put("status", 200)
                    .put("value", JSONObject().put("message", "y".repeat(30000))))
                assertEquals(30000, next(sender).getJSONObject("value").getString("message").length)
            }
            send("/v1/pair/request", local)
            assertEquals("error", next(sender).getString("kind"))
            assertEquals(0, (call(receiver, "poll") as JSONArray).length())
            send("/v1/pair/invitation", remote, 16)
            call(receiver, "respond", JSONObject().put("id", next(receiver).getLong("id")).put("status", 200)
                .put("value", JSONObject().put("text", "x".repeat(50))))
            assertEquals("peer_response_too_large", next(sender).getString("code"))
            relay.hold = true
            val request = send("/v1/transports/network", remote)
            assertTrue(relay.held.await(3, TimeUnit.SECONDS))
            call(sender, "cancel", JSONObject().put("id", request))
            assertTrue(relay.cancelled.await(3, TimeUnit.SECONDS))
            assertEquals(0, (call(receiver, "poll") as JSONArray).length())
        } finally {
            sender.close(); receiver.close(); sockets.close()
            relay.stop(1000)
            aliases.forEach { store.deleteEntry(it) }
        }
    }
}
