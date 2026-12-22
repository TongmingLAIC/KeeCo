package ac.cn.tlaic.keeco.trusted

import ac.cn.tlaic.keeco.feishuDeviceGrantIntent
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.KeyStore
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HttpsURLConnection

/**
 * Explicitly opt in with feishuMode=fixture|authorize|read|live and feishuCase=calendar|tasks|both.
 * The live stages share only this test's private SQLite and Android Keystore namespace.
 * No reusable secret, account identity, verification link or conversation enters test output.
 */
@RunWith(AndroidJUnit4::class)
class FeishuConversationInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val args = InstrumentationRegistry.getArguments()
    private lateinit var host: TrustedHost
    private val evidence = Bundle()

    @Test
    fun deviceGrantOnlyTargetsFeishuForOfficialChallenges() {
        fun link(target: String) = Uri.parse("https://applink.feishu.cn/client/web_url/open")
            .buildUpon().appendQueryParameter("mode", "window").appendQueryParameter("url", target).build()
        val grant = link("https://accounts.feishu.cn/oauth/v1/device/verify?user_code=QA-12")
        check(feishuDeviceGrantIntent(grant)?.`package` == "com.ss.android.lark")
        check(feishuDeviceGrantIntent(link("https://open.feishu.cn/page/cli?user_code=QA-12")) != null)
        check(feishuDeviceGrantIntent(link("https://other.invalid/page/cli?user_code=QA-12")) == null)
        check(feishuDeviceGrantIntent(grant.buildUpon().appendQueryParameter("url", "https://other.invalid").build()) == null)
    }

    @Test
    fun acceptance() {
        val mode = args.getString("feishuMode")
        assumeTrue("opt-in Feishu acceptance", mode != null)
        check(context.packageName.matches(Regex("""ac\.cn\.tlaic\.keeco\.acceptance\.feishuqa[a-z0-9]+""")))
        val access = args.getString("feishuCase")!!
        check(access in setOf("calendar", "tasks", "both"))
        when (mode) {
            "authorize" -> check(args.getString("feishuAuthorizeConfirmed") == "1")
            "read", "live" -> check(args.getString("feishuReadConfirmed") == "1")
            "fixture" -> Unit
            else -> error("unknown mode")
        }

        val fixture = mode == "fixture"
        val suffix = if (fixture) "fs-" + UUID.randomUUID().toString().take(16) else "fs-acceptance-v1"
        val folder = File(if (fixture) context.codeCacheDir else context.noBackupFilesDir, suffix)
        val file = File(folder, "owner.sqlite")
        try {
            evidence.putBoolean("databasePresent", file.isFile)
            if (mode == "live" || mode == "read") check(file.isFile)
            val transport = if (mode == "authorize" || mode == "read") null else FeishuAcceptanceTransport(
                args.getString("feishuPort")!!.toInt(), fixture, access
            )
            try {
                open(file, suffix, transport, if (mode == "read") access else null)
                try {
                    host.initialize().get(60, TimeUnit.SECONDS)
                    call("owner.bootstrap")
                    evidence.putBoolean("hostReady", true)
                    val state = grant("status")
                    val connection = when (mode) {
                        "authorize" -> authorize(state, access, true)
                        "fixture" -> authorize(state, access, false)
                        else -> state
                    }
                    check(connection["phase"] == "connected")
                    evidence.putBoolean("connected", true)
                    val matches = connection["access"] == "both" || connection["access"] == access
                    evidence.putBoolean("scopeMatched", matches)
                    check(matches)
                    if (mode == "read") verifyReads(access, connection["id"] as String)
                    if (transport != null) {
                        configureModel(transport)
                        if (access != "tasks") {
                            conversation(transport, tasks = false)
                            evidence.putBoolean("calendarVerified", true)
                        }
                        if (access != "calendar") {
                            conversation(transport, tasks = true)
                            evidence.putBoolean("tasksVerified", true)
                        }
                    }
                } finally {
                    host.close().get(60, TimeUnit.SECONDS)
                }
            } finally {
                transport?.close()
                transport?.report(evidence)
            }
        } catch (_: Throwable) {
            // Exceptions from the platform or an upstream must never carry the original payload.
            throw AssertionError("Feishu acceptance failed")
        } finally {
            if (fixture) {
                check(folder.deleteRecursively())
                File(context.filesDir, "secure-storage/keeco.trusted.v1." + suffix).deleteRecursively()
                KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
                    .deleteEntry("keeco.trusted.v1." + suffix)
            }
            instrumentation.sendStatus(0, evidence)
        }
    }

    private fun open(file: File, suffix: String, transport: FeishuAcceptanceTransport?, readAccess: String?) {
        fun source(name: String) = context.assets.open("keeco/" + name + ".js")
            .bufferedReader().use { it.readText() }
        val binding = KeecoSqliteBinding.open(file)
        val sink = AtomicReference<((String, String) -> Unit)?>()
        val engine = try {
            val keys = KeecoKeystore.open(context, aliasSuffix = suffix)
            if (KeecoLegacyEnvelopeCensus.survey(binding)) keys.notePreexistingEnvelopeEvidence()
            TrustedQuickJsEngine.create(
                source("trusted-identity"), source("trusted-dispatch"), binding,
                KeecoSecretBox(keys), appContext = context, useCache = false
            ) { id, data -> sink.get()?.invoke(id, data) }
        } catch (failure: Throwable) {
            binding.close()
            throw failure
        }
        engine.setConnectionFactoryForTest(transport ?: TrustedQuickJsEngine.ConnectionFactory { uri ->
            check(uri.scheme == "https" && uri.port == -1 && uri.userInfo == null)
            val path = uri.rawPath
            val allowed = when (uri.host) {
                "accounts.feishu.cn" -> if (readAccess == null) path in FeishuAcceptanceTransport.AUTH
                    else path == FeishuAcceptanceTransport.TOKEN
                "open.feishu.cn" -> path == FeishuAcceptanceTransport.INFO || (readAccess != null &&
                    (readAccess != "calendar" && path == FeishuAcceptanceTransport.TASKS ||
                    readAccess != "tasks" && (path == FeishuAcceptanceTransport.CALENDARS ||
                    path.matches(Regex("/open-apis/calendar/v4/calendars/[^/]+/events/instance_view")))))
                else -> false
            }
            check(allowed)
            uri.toURL().openConnection() as HttpsURLConnection
        })
        host = TrustedHost.adopt(engine)
        sink.set { id, json -> host.onRawSettlement(id, json) }
    }

    private fun call(entry: String, payload: Map<String, Any?>? = null): Map<*, *> {
        val settlement = host.invoke(entry, payload?.let { TrustedWire.write(it) }, 130_000L)
            .get(135, TimeUnit.SECONDS)
        check(settlement.ok)
        val result = settlement.result as Map<*, *>
        check(result["ok"] != false)
        return if (result["ok"] == true && result["status"] is Number)
            result["body"] as Map<*, *> else result
    }

    private fun grant(action: String, vararg params: Pair<String, Any?>): Map<*, *> {
        val reply = call("feishu.personal", mapOf("action" to action, *params))
        val flag = when (reply["phase"]) {
            "expired" -> "grantExpired"
            "error" -> when (reply["reason"]) {
                "retry" -> "grantRetry"
                "denied" -> "grantDenied"
                "unavailable" -> "grantUnavailable"
                else -> "grantFailed"
            }
            else -> null
        }
        if (flag != null) evidence.putBoolean(flag, true)
        return reply
    }

    // This diagnostic never calls a model. Only counts and pagination flags leave the device.
    private fun verifyReads(access: String, id: String) {
        fun page(action: String, vararg args: Pair<String, Any?>): Map<*, *> {
            val result = grant(action, "id" to id, *args)
            check(result["phase"] == action && result["id"] == id)
            return result
        }
        var passed = true
        if (access != "tasks") {
            val calendar = runCatching {
                val list = page("calendars")["items"] as List<*>
                evidence.putInt("calendarCount", list.size)
                evidence.putBoolean("emptyCalendarList", list.isEmpty())
                val first = (list.first() as Map<*, *>)["calendarId"] as String
                val day = Calendar.getInstance().apply {
                    set(Calendar.HOUR_OF_DAY, 0)
                    set(Calendar.MINUTE, 0)
                    set(Calendar.SECOND, 0)
                    set(Calendar.MILLISECOND, 0)
                }
                val clock = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
                    timeZone = TimeZone.getTimeZone("UTC")
                }
                val from = clock.format(day.time)
                day.add(Calendar.DAY_OF_MONTH, 1)
                val events = page("events", "calendarId" to first, "from" to from, "to" to clock.format(day.time))
                evidence.putInt("eventReceiptCount", (events["items"] as List<*>).size)
                evidence.putBoolean("eventMore", events["more"] as Boolean)
            }.isSuccess
            evidence.putBoolean("calendarVerified", calendar)
            passed = calendar
        }
        if (access != "calendar") {
            val tasks = runCatching {
                val pending = page("tasks")
                evidence.putInt("taskReceiptCount", (pending["items"] as List<*>).size)
                evidence.putBoolean("taskMore", pending.containsKey("cursor"))
            }.isSuccess
            evidence.putBoolean("tasksVerified", tasks)
            passed = passed && tasks
        }
        check(passed)
    }

    private fun authorize(initial: Map<*, *>, access: String, launch: Boolean): Map<*, *> {
        var state = if (initial["phase"] == "idle") grant("connect", "access" to access) else initial
        val shown = mutableSetOf<String>()
        var polls = 0
        var retries = 0
        val deadline = System.nanoTime() + TimeUnit.MINUTES.toNanos(10)
        while (state["phase"] == "waiting" || state["phase"] == "registered") {
            check(System.nanoTime() < deadline)
            if (state["phase"] == "waiting") {
                check(state["access"] == access)
                val stage = state["stage"] as String
                check(stage in setOf("application", "consent"))
                if (shown.add(stage)) {
                    if (launch) showVerification(stage, state["userCode"] as String)
                    evidence.putBoolean(stage, true)
                    instrumentation.sendStatus(0, Bundle(evidence))
                }
            }
            Thread.sleep(((state["retryInMs"] as? Number)?.toLong() ?: 2000L).coerceIn(250L, 60000L) + 100)
            val currentId = state["id"]
            evidence.putInt("pollCount", ++polls)
            state = grant("poll", "id" to currentId)
            if (state["phase"] == "error" && state["reason"] == "retry" && ++retries <= 3) {
                state = grant("status")
                check(state["id"] == currentId)
            }
        }
        return state
    }

    private fun showVerification(stage: String, userCode: String) {
        check(userCode.matches(Regex("[A-Za-z0-9_-]{1,128}")))
        val base = if (stage == "application") "https://open.feishu.cn/page/cli"
            else "https://accounts.feishu.cn/oauth/v1/device/verify"
        val url = Uri.parse(base).buildUpon().appendQueryParameter("user_code", userCode).build()
        val appLink = Uri.parse("https://applink.feishu.cn/client/web_url/open").buildUpon()
            .appendQueryParameter("mode", "window").appendQueryParameter("url", url.toString()).build()
        context.startActivity(checkNotNull(feishuDeviceGrantIntent(appLink))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun configureModel(transport: FeishuAcceptanceTransport) {
        val key = "fs-" + UUID.randomUUID().toString().take(8)
        val provider = call("model.provider.save", mapOf(
            "providerKey" to key, "name" to key, "baseUrl" to transport.baseUrl,
            "apiKey" to transport.placeholder
        ))
        val providerId = (provider["data"] as Map<*, *>)["id"]
        evidence.putBoolean("providerSaved", true)
        call("model.model.save", mapOf(
            "providerId" to providerId, "modelId" to key, "displayName" to key,
            "upstreamModelId" to FeishuAcceptanceTransport.MODEL, "protocol" to "openai.chat"
        ))
        call("model.settings.save", mapOf("defaultModelId" to key))
        evidence.putBoolean("modelReady", true)
    }

    private fun conversation(transport: FeishuAcceptanceTransport, tasks: Boolean) {
        val prompt = when {
            transport.fixture && tasks -> "我还有哪些飞书任务没完成？"
            transport.fixture -> "帮我看看今天的飞书日程"
            tasks -> "我还有哪些飞书任务没完成？只读一次，按本次返回的 count 用阿拉伯数字回答共几项。"
            else -> "帮我看看今天的飞书日程。先列日历，只读列表第一本日历，按本次返回的 count 用阿拉伯数字回答共几项。"
        }
        val draft = call("session.draft.create")
        val submitted = call("session.input.submit", mapOf(
            "submissionToken" to draft["submissionToken"], "kind" to "advance", "text" to prompt,
            "executionOptions" to mapOf("taskMode" to "execute", "approvalMode" to "on_risk")
        ))
        val id = submitted["sessionId"] as String
        val input = mutableMapOf<String, Any?>("sessionId" to id)
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(180)
        while (System.nanoTime() < deadline) {
            val page = call("session.events.poll", input)
            page["cursor"]?.let { input["cursor"] = it }
            page["nextPreviewSeq"]?.let { input["previewSeq"] = it }
            val terminal = (page["events"] as List<*>).filterIsInstance<Map<*, *>>()
                .firstOrNull { it["type"] == "run.settled" }?.get("payload") as? Map<*, *>
            if (terminal != null) {
                check(terminal["status"] == "succeeded")
                val history = call("session.history", mapOf("sessionId" to id))
                val answer = (history["items"] as List<*>).filterIsInstance<Map<*, *>>()
                    .filter { it["kind"] == "agent_message" }
                    .mapNotNull { (it["payload"] as? Map<*, *>)?.get("text") as? String }
                    .last { it.isNotBlank() }
                transport.verify(tasks, answer)
                return
            }
            if (page["eventsPending"] != true) Thread.sleep(300)
        }
        error("session timeout")
    }
}
