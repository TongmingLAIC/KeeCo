package ac.cn.tlaic.keeco

import android.net.Network
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** A fresh client per approved transfer. The checked DNS answers are the exact addresses passed to the socket. */
internal object KeecoDownloadSource {
    const val LIMIT = 128L * 1024 * 1024
    class Failure(val reason: String) : IOException(reason)
    private val namePattern = Regex("[/\\\\\\p{Cc}\\p{Cf}]")
    private val pattern = Regex("https://([a-zA-Z0-9.-]{1,253})(?:/[^?#\\\\\\s\\p{Cc}\\p{Cf}\\p{Z}]*)?")
    private val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
    private val suffix = Regex("[a-z]{2,63}")

    fun validName(name: String) = name.length in 1..180 && name == name.trim() && !name.startsWith(".") &&
        !namePattern.containsMatchIn(name)

    fun parse(raw: String): HttpUrl? {
        if (raw.length > 2048) return null
        val domain = pattern.matchEntire(raw)?.groupValues?.get(1)?.lowercase() ?: return null
        val parts = domain.split('.')
        if (parts.size < 2 || !suffix.matches(parts.last()) ||
            parts.last() in setOf("local", "localhost", "internal", "lan", "home", "arpa", "invalid") ||
            parts.any { it.startsWith("xn--") || !label.matches(it) }) return null
        return raw.toHttpUrlOrNull()?.takeIf { it.host == domain && it.isHttps && it.port == 443 &&
            it.encodedUsername.isEmpty() && it.encodedPassword.isEmpty() && it.query == null && it.fragment == null }
    }

    fun publicAddress(ip: InetAddress): Boolean {
        val octets = ip.address.map { it.toInt() and 255 }
        val (a, b, c, d) = octets
        if (octets.size == 4) return when (a) {
            0, 10, 127 -> false
            100 -> b !in 64..127
            169 -> b != 254
            172 -> b !in 16..31
            192 -> b != 168 && !(b == 0 && (c == 0 || c == 2)) && !(b == 88 && c == 99)
            198 -> b !in 18..19 && !(b == 51 && c == 100)
            203 -> b != 0 || c != 113
            else -> a < 224
        }
        // Global unicast only. Reject special assignments, documentation, 6to4 and translation prefixes.
        return octets.size == 16 && a in 0x20..0x3f &&
            !(a == 0x20 && (b == 2 || b == 1 && (c < 2 || c == 0xd && d == 0xb8))) &&
            !(a == 0x3f && b == 0xff && c < 16)
    }

    internal fun addresses(expected: String, requested: String, resolved: Array<InetAddress>): List<InetAddress> {
        if (expected != requested || resolved.isEmpty() || resolved.any { !publicAddress(it) }) throw Failure("invalid_source")
        return resolved.toList()
    }

    fun call(network: Network, url: HttpUrl): Call {
        val attempted = AtomicBoolean()
        val client = OkHttpClient.Builder()
            .socketFactory(network.socketFactory)
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    if (hostname != url.host) throw Failure("invalid_source")
                    return addresses(url.host, hostname, network.getAllByName(hostname))
                }
            })
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .proxy(Proxy.NO_PROXY).cookieJar(CookieJar.NO_COOKIES)
            .authenticator(Authenticator.NONE).proxyAuthenticator(Authenticator.NONE)
            .connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).callTimeout(8, TimeUnit.MINUTES)
            .addNetworkInterceptor { chain ->
                // Also fence protocol-level follow-ups, including HTTP 503 Retry-After: 0.
                val request = chain.request()
                val address = chain.connection()?.route()?.socketAddress?.address
                if (!attempted.compareAndSet(false, true) || request.url != url || request.method != "GET" ||
                    address == null || !publicAddress(address) ||
                    listOf("Authorization", "Proxy-Authorization", "Cookie").any { request.header(it) != null })
                    throw Failure("invalid_source")
                chain.proceed(request)
            }.build()
        return client.newCall(Request.Builder().url(url).header("Accept-Encoding", "identity").build())
    }
}
