package ac.cn.tlaic.keeco.trusted

import android.net.Uri
import android.os.Bundle
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataInputStream
import java.net.Socket
import java.net.URI
import java.util.Calendar
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocket

/** The TLS peer is test-only. Live Feishu requests retain the platform trust store. */
internal class FeishuAcceptanceTransport(
    private val port: Int,
    val fixture: Boolean,
    private val access: String
) : TrustedQuickJsEngine.ConnectionFactory, AutoCloseable {
    companion object {
        const val MODEL = "keeco-android-acceptance"
        const val INFO = "/open-apis/authen/v1/user_info"
        private const val REGISTER = "/oauth/v1/app/registration"
        private const val CONSENT = "/oauth/v1/device_authorization"
        const val TOKEN = "/oauth/v3/token"
        val AUTH = setOf(REGISTER, CONSENT, TOKEN)
        const val CALENDARS = "/open-apis/calendar/v4/calendars"
        private const val EVENTS = "/events/instance_view"
        const val TASKS = "/open-apis/task/v2/tasks"
        private const val CHAT = "/v1/chat/completions"
    }

    private val marker = UUID.randomUUID().toString().take(8)
    private val alias = "calendar-" + UUID.randomUUID().toString().take(8)
    private val calendarReads = AtomicInteger()
    private val eventReads = AtomicInteger()
    private val taskReads = AtomicInteger()
    private val modelCalls = AtomicInteger()
    private val modelAccepted = AtomicInteger()
    @Volatile private var modelFailureStatus: Int? = null
    private val rejected = AtomicInteger()
    @Volatile private var firstCalendar: String? = null
    @Volatile private var events: Int? = null
    @Volatile private var tasks: Int? = null
    private val start = Calendar.getInstance().apply {
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }
    private fun at(minutes: Int): String {
        val date = start.clone() as Calendar
        if (minutes == 1440) date.add(Calendar.DAY_OF_MONTH, 1)
        else date.set(Calendar.MINUTE, minutes)
        return (date.timeInMillis / 1000).toString()
    }

    // The model provider only stores an inert random label. The gateway ticket stays in RAM.
    val placeholder = UUID.randomUUID().toString()
    private val ticket = Socket("127.0.0.1", port.also { check(it in 1..65535) }).use { socket ->
        socket.soTimeout = 5000
        socket.getOutputStream().write(
            "GET /native-config HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n".toByteArray()
        )
        val response = socket.getInputStream().bufferedReader().readText()
        JSONObject(response.substringAfter("\r\n\r\n")).getString("ticket")
            .also { check(it.matches(Regex("[0-9a-f]{64}"))) }
    }
    private val tls = TrustedHttpFacilityInstrumentedTest()
    private val pinned = tls.testPinnedConnectionFactory()
    private val peer = TrustedHttpFacilityInstrumentedTest.TlsPeer(tls.serverSslContext()) { socket ->
        socket.use {
            try { serve(it) } catch (_: Exception) { rejected.incrementAndGet() }
        }
    }.apply { start() }
    private val origin = "https://127.0.0.1:" + peer.port
    val baseUrl = origin + "/v1"

    override fun close() = peer.stop()

    override fun open(uri: URI): HttpsURLConnection {
        check(uri.scheme == "https" && uri.userInfo == null && uri.fragment == null)
        if (uri.toString() == origin + CHAT) return pinned.open(uri)
        check(uri.port == -1)
        val path = uri.rawPath
        val query = Uri.parse(uri.toString())
        var target = uri
        when {
            uri.host == "accounts.feishu.cn" -> check(if (fixture) path in AUTH else path == TOKEN)
            uri.host != "open.feishu.cn" -> error("destination")
            path == INFO -> Unit
            path == CALENDARS -> {
                check(access != "tasks")
                calendarReads.incrementAndGet()
            }
            path == TASKS -> {
                check(access != "calendar" && query.getQueryParameter("type") == "my_tasks" &&
                    query.getQueryParameter("completed") == "false")
                taskReads.incrementAndGet()
            }
            path == CALENDARS + "/" + (if (fixture) "main" else alias) + EVENTS -> {
                check(access != "tasks" && query.getQueryParameter("start_time") == at(0) &&
                    query.getQueryParameter("end_time") == at(1440))
                if (!fixture) {
                    val id = checkNotNull(firstCalendar)
                    check(id !in setOf(".", ".."))
                    target = URI("https://open.feishu.cn" + CALENDARS + "/" + Uri.encode(id) +
                        EVENTS + "?" + uri.rawQuery)
                }
                eventReads.incrementAndGet()
            }
            else -> error("unexpected operation")
        }
        if (!fixture) return target.toURL().openConnection() as HttpsURLConnection
        return pinned.open(URI(origin + path + (uri.rawQuery?.let { "?" + it } ?: "")))
    }

    private fun serve(socket: SSLSocket) {
        socket.soTimeout = 15_000
        val input = DataInputStream(socket.inputStream.buffered())
        fun line(): String = buildString {
            while (length < 8192) {
                val byte = input.readUnsignedByte()
                if (byte == 10) return@buildString
                if (byte != 13) append(byte.toChar())
            }
            error("header too large")
        }
        val (method, path) = line().split(' ')
        val headers = mutableMapOf<String, String>()
        while (true) {
            val header = line()
            if (header.isEmpty()) break
            check(headers.size < 64)
            headers[header.substringBefore(':').lowercase()] = header.substringAfter(':').trim()
        }
        val size = headers["content-length"]?.toInt() ?: 0
        check(size in 0..2_097_152 && "transfer-encoding" !in headers)
        val body = ByteArray(size).also { input.readFully(it) }.toString(Charsets.UTF_8)
        if (path == CHAT) {
            check(method == "POST" && headers["authorization"] == "Bearer " + placeholder)
            val safe = modelRequest(JSONObject(body)).toByteArray()
            Socket("127.0.0.1", port).use { relay ->
                relay.soTimeout = 150_000
                val head = "POST " + CHAT + " HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n" +
                    "Authorization: Bearer " + ticket + "\r\nContent-Type: application/json\r\n" +
                    "Content-Length: " + safe.size + "\r\n\r\n"
                relay.getOutputStream().apply { write(head.toByteArray()); write(safe); flush() }
                modelCalls.incrementAndGet()
                val inputStream = DataInputStream(relay.getInputStream().buffered())
                val prefix = ByteArray(12).also { inputStream.readFully(it) }
                val status = prefix.toString(Charsets.US_ASCII).removePrefix("HTTP/1.1 ").toInt()
                if (status == 200) modelAccepted.incrementAndGet() else modelFailureStatus = status
                socket.outputStream.write(prefix)
                inputStream.copyTo(socket.outputStream)
            }
            return
        }
        check(fixture)
        val route = path.substringBefore('?')
        if (route in AUTH) check(method == "POST")
        else check(method == "GET" && headers["authorization"] == "Bearer private-access-token")
        val json = TrustedWire.write(fixtureResponse(route, body)).toByteArray()
        val head = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\n" +
            "Content-Length: " + json.size + "\r\n\r\n"
        socket.outputStream.apply { write(head.toByteArray()); write(json); flush() }
    }

    /** Match each receipt to a model-issued tool call before allowing it over the reverse tunnel. */
    private fun modelRequest(body: JSONObject): String {
        val messages = body.getJSONArray("messages")
        val tools = mutableMapOf<String, String>()
        for (i in 0 until messages.length()) {
            val message = messages.getJSONObject(i)
            val calls = message.optJSONArray("tool_calls")
            if (message.getString("role") == "assistant" && calls != null) {
                for (j in 0 until calls.length()) {
                    val call = calls.getJSONObject(j)
                    tools[call.getString("id")] = call.getJSONObject("function").getString("name")
                }
            }
            if (message.getString("role") != "tool") continue
            val tool = tools[message.getString("tool_call_id")]
            val phase = when (tool) {
                "tools_load" -> continue
                "feishu-calendar_list-calendars" -> "calendars"
                "feishu-calendar_read-events" -> "events"
                "feishu-task_get-my-tasks" -> "tasks"
                else -> error("unexpected tool")
            }
            val raw = message.getString("content")
            val result = JSONObject(raw.substringBeforeLast("Receipt callId: "))
            check(result.getString("phase") == phase && result.getString("source") == "飞书")
            val items = result.getJSONArray("items")
            val safe = JSONObject().put("phase", phase).put("source", "飞书")
            if (phase == "calendars") {
                if (!fixture) {
                    firstCalendar = items.getJSONObject(0).getString("calendarId")
                    safe.put("items", JSONArray().put(JSONObject().put("calendarId", alias).put("title", "日历1")))
                }
            } else {
                if (fixture) check(raw.contains(marker))
                safe.put("count", items.length()).put("more", result.getBoolean("more"))
                if (phase == "events") events = items.length() else tasks = items.length()
            }
            if (!fixture) message.put("content", safe.toString())
        }
        return body.toString().also {
            check(!Regex("private-(access|refresh|device|client)|USER-42").containsMatchIn(it))
        }
    }

    fun verify(task: Boolean, answer: String) {
        check(modelAccepted.get() >= 2 && modelFailureStatus == null)
        val count = if (task) {
            check(taskReads.get() > 0)
            checkNotNull(tasks)
        } else {
            check(calendarReads.get() > 0 && eventReads.get() > 0)
            checkNotNull(events)
        }
        if (!fixture) {
            check(Regex("(?<![0-9])" + count + """(?:\*\*)?\s*(?:项|个|条|场|$)""").containsMatchIn(answer))
        } else {
            check(answer.contains(marker))
            if (task) check(count == 1 && answer.contains("核对预算"))
            else check(count == 2 && answer.contains("晨会") && answer.contains("评审") &&
                answer.contains("15:00") && !Regex("昨天结束|旧评审|明日交接").containsMatchIn(answer))
        }
    }

    fun report(bundle: Bundle) {
        bundle.putInt("modelCalls", modelCalls.get())
        bundle.putInt("modelResponses", modelAccepted.get())
        modelFailureStatus?.let { bundle.putInt("modelFailureStatus", it) }
        bundle.putInt("calendarReads", calendarReads.get())
        bundle.putInt("eventReads", eventReads.get())
        bundle.putInt("taskReads", taskReads.get())
        bundle.putInt("relayErrors", rejected.get())
        events?.let { bundle.putInt("eventReceiptCount", it) }
        tasks?.let { bundle.putInt("taskReceiptCount", it) }
    }

    private fun fixtureResponse(path: String, body: String): Map<String, Any> {
        val code = "USER-42"
        val challenge = mapOf("device_code" to "private-device-code", "user_code" to code,
            "expires_in" to 300, "interval" to 1)
        fun data(vararg fields: Pair<String, Any>) = mapOf("code" to 0, "data" to mapOf(*fields))
        fun event(title: String, from: Int, to: Int, status: String = "confirmed") = mapOf(
            "event_id" to "evt-" + from, "summary" to title, "status" to status,
            "start_time" to mapOf("timestamp" to at(from)), "end_time" to mapOf("timestamp" to at(to))
        )
        return when (path) {
            REGISTER -> if (body.contains("action=begin")) challenge
                else mapOf("client_id" to "cli_phone", "client_secret" to "private-client-secret")
            CONSENT -> challenge + ("verification_uri_complete" to
                "https://accounts.feishu.cn/oauth/v1/device/verify?user_code=" + code)
            TOKEN -> mapOf(
                "code" to 0, "token_type" to "Bearer", "access_token" to "private-access-token",
                "refresh_token" to "private-refresh-token", "expires_in" to 3600,
                "refresh_token_expires_in" to 7200, "scope" to (
                    (if (access == "tasks") "" else "calendar:calendar:read calendar:calendar.event:read ") +
                    "offline_access" + (if (access == "calendar") "" else " task:task:read"))
            )
            INFO -> data("open_id" to "ou_user", "tenant_key" to "tenant", "name" to "本机用户")
            CALENDARS -> data("has_more" to false, "calendar_list" to listOf(mapOf(
                "calendar_id" to "main", "summary" to "日程", "role" to "owner", "type" to "primary"
            )))
            CALENDARS + "/main" + EVENTS -> data("items" to listOf(
                event("昨天结束", -60, 0), event("晨会" + marker, 540, 570),
                event("旧评审", 800, 840, "cancelled"), event("评审" + marker, 900, 960),
                event("明日交接", 1440, 1470)
            ))
            TASKS -> data("has_more" to false, "items" to listOf(
                mapOf("guid" to "guid", "summary" to "核对预算" + marker)
            ))
            else -> error("unexpected fixture")
        }
    }
}
