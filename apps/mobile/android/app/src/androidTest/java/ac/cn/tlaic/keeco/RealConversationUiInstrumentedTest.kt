package ac.cn.tlaic.keeco

import android.content.Context
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import ac.cn.tlaic.keeco.trusted.TrustedQuickJsEngine
import org.json.JSONObject
import org.json.JSONArray
import org.json.JSONTokener
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayInputStream
import java.io.File
import java.net.InetAddress
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.*
import kotlin.concurrent.thread

/** Real shared renderer input and controls, over an isolated native owner and authorized model. */
@RunWith(AndroidJUnit4::class)
class RealConversationUiInstrumentedTest {
    private class Probe {
        val pending = ConcurrentHashMap<String, CompletableFuture<String>>()
        @JavascriptInterface fun done(key: String, value: String) { pending[key]?.complete(value) }
    }
    private var sequence = 0
    private fun evaluate(web: WebView, script: String): String {
        val result = CompletableFuture<String>()
        web.post { web.evaluateJavascript(script) { result.complete(it) } }
        return JSONTokener(result.get(20, TimeUnit.SECONDS)).nextValue().toString()
    }
    private fun async(web: WebView, probe: Probe, expression: String): JSONObject {
        val key = "ui-probe-${++sequence}"
        val future = CompletableFuture<String>(); probe.pending[key] = future
        evaluate(web, "Promise.resolve().then(async()=>($expression)).then(v=>keecoRealUiProbe.done('${key}',JSON.stringify({ok:true,value:v})),()=>keecoRealUiProbe.done('${key}',JSON.stringify({ok:false})))")
        try {
            val result = JSONObject(future.get(25, TimeUnit.SECONDS))
            assertTrue("isolated UI bridge operation must succeed", result.getBoolean("ok"))
            return result.getJSONObject("value")
        } finally { probe.pending.remove(key) }
    }
    private fun call(web: WebView, probe: Probe, operation: String, payload: JSONObject? = JSONObject()): JSONObject {
        val key = "nb-" + (++sequence).toString(16).padStart(32, '0')
        val response = async(web, probe, "window.__keecoNativeBridge.request(${JSONObject().put("kind","request").put("protocol",JSONObject().put("major",1).put("minor",15)).put("key",key).put("operation",operation).put("payload",payload ?: JSONObject.NULL)})")
        assertEquals("bridge operation $operation failureCode=" + response.optJSONObject("failure")?.optString("code"), "result", response.optString("kind"))
        val value = response.getJSONObject("result")
        assertNotEquals("owner operation $operation", false, value.opt("ok"))
        return value
    }
    private fun awaitUi(web: WebView, description: String, timeoutMs: Long = 30000, predicate: String) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (evaluate(web, "Boolean($predicate)") == "true") return
            Thread.sleep(200)
        }
        throw AssertionError(description)
    }
    private fun screenshot(context: Context, name: String) {
        val folder = File(context.cacheDir, "real-conversation-ui-evidence").apply { mkdirs() }
        InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { bitmap ->
            File(folder, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
            bitmap.recycle()
        }
    }
    private fun terminalEvidence(web: WebView, probe: Probe, session: String): JSONObject {
        val detail = call(web, probe, "session.detail", JSONObject().put("sessionId", session))
        val states = JSONArray()
        val inputs = detail.optJSONArray("inputs") ?: JSONArray()
        for (index in 0 until inputs.length()) {
            val input = inputs.getJSONObject(index)
            states.put(JSONObject().put("kind", input.optString("kind")).put("status", input.optString("status")))
        }
        val settlements = JSONArray()
        var cursor: String? = null
        for (pageIndex in 0 until 3) {
            val payload = JSONObject().put("sessionId", session).put("limit", 100)
            if (cursor != null) payload.put("cursor", cursor)
            val page = call(web, probe, "session.events", payload)
            val events = page.optJSONArray("events") ?: JSONArray()
            for (index in 0 until events.length()) {
                val event = events.getJSONObject(index)
                if (event.optString("type") == "run.settled") settlements.put(event.optLong("seq", -1))
            }
            val next = page.optString("cursor").takeIf { it.isNotEmpty() }
            if (events.length() == 0 || next == null || next == cursor) break
            cursor = next
        }
        val live = detail.optJSONObject("liveRun")
        return JSONObject().put("sessionId", session).put("eventHead", detail.opt("eventHead"))
            .put("liveRun", if (live == null) JSONObject.NULL else JSONObject().put("runId", live.optString("runId")).put("status", live.optString("status")))
            .put("inputs", states).put("runSettledSeq", settlements)
    }

    @Test fun newConversationPreparationProtectsAcceptedInput() {
        org.junit.Assume.assumeTrue("Run with an actual simulator touch controller", InstrumentationRegistry.getArguments().getString("externalTouch") == "true")
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        TrustedHostHolder.release(context).get(60, TimeUnit.SECONDS)
        val defaultDatabase = TrustedHostHolder.databaseFile(context)
        val stamp = Pair(defaultDatabase.lastModified(), defaultDatabase.length())
        val root = File(context.codeCacheDir, "preparation-ui-${System.nanoTime()}").apply { mkdirs() }
        val isolated = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir(): File = File(root, "files").apply { mkdirs() }
            override fun getNoBackupFilesDir(): File = File(root, "no-backup").apply { mkdirs() }
        }
        try {
            TrustedHostHolder.getOrCreate(isolated)
            TrustedHostHolder.requestStart(isolated)
            val deadline = System.currentTimeMillis() + 30000
            while (TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY && System.currentTimeMillis() < deadline) Thread.sleep(100)
            assertEquals(TrustedHostHolder.Readiness.READY, TrustedHostHolder.currentReadiness())
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                val installed = CompletableFuture<Pair<WebView, Probe>>()
                scenario.onActivity { activity ->
                    val web = activity.keeCoWebView ?: throw AssertionError("shared WebView absent")
                    val probe = Probe(); web.addJavascriptInterface(probe, "keecoRealUiProbe"); web.reload()
                    installed.complete(Pair(web, probe))
                }
                val (web, probe) = installed.get(20, TimeUnit.SECONDS)
                try {
                    awaitUi(web, "shared UI and bridge", predicate = "typeof window.__keecoNativeBridge==='object' && document.readyState==='complete' && !!document.querySelector('textarea.agent-composer__input')")
                    awaitUi(web, "first-use guide", predicate = "!!document.querySelector('.personal-welcome') && Array.from(document.querySelectorAll('button')).some(e=>e.textContent.trim()==='先看看工作台')")
                    evaluate(web, "Array.from(document.querySelectorAll('button')).find(e=>e.getClientRects().length&&e.textContent.trim()==='先看看工作台')?.click();true")
                    awaitUi(web, "first-use guide dismissed", predicate = "!document.querySelector('.personal-welcome')")
                    val account = call(web, probe, "owner.current", null).getJSONObject("ownerUser").getString("userId")
                    val bytes = "附件准备状态回归".toByteArray(Charsets.UTF_8)
                    val upload = call(web, probe, "attachment.begin", JSONObject().put("name", "preparation.txt").put("mediaType", "text/plain").put("sizeBytes", bytes.size)).getString("uploadId")
                    call(web, probe, "attachment.append", JSONObject().put("uploadId", upload).put("offset", 0).put("data", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)))
                    val saved = call(web, probe, "attachment.commit", JSONObject().put("uploadId", upload))
                    assertEquals("pending", saved.getString("status"))
                    val refs = JSONArray().put(JSONObject().put("fileId", saved.getString("id")).put("name", "preparation.txt").put("mimeType", "text/plain").put("sizeBytes", bytes.size))
                    evaluate(web, "localStorage.setItem('keeco.session.attachments.'+${JSONObject.quote(account)}+'.new',${JSONObject.quote(refs.toString())});window.dispatchEvent(new CustomEvent('keeco-session-attachments-changed',{detail:{userId:${JSONObject.quote(account)},scope:'new'}}));true")
                    awaitUi(web, "actual native pending attachment", predicate = "!!document.querySelector('.agent-home-attachment.is-uploading')")
                    evaluate(web, "document.querySelector('button[aria-label=\"展开导航\"]')?.click();true")
                    awaitUi(web, "new conversation navigation", predicate = "Array.from(document.querySelectorAll('a')).some(e=>e.getClientRects().length&&e.textContent.trim()==='新会话')")
                    evaluate(web, "Array.from(document.querySelectorAll('a')).find(e=>e.getClientRects().length&&e.textContent.trim()==='新会话').click();true")
                    val visibleInput = "Array.from(document.querySelectorAll('textarea.agent-composer__input')).find(e=>e.getClientRects().length)"
                    awaitUi(web, "preparation cannot accept text", predicate = "(()=>{const e=$visibleInput;return e&&(e.disabled||e.readOnly)})()")
                    assertEquals("true", evaluate(web, "Array.from(document.querySelectorAll('.agent-home-send')).filter(e=>e.getClientRects().length).every(e=>e.disabled)"))
                    val remove = "Array.from(document.querySelectorAll('[aria-label=\"移除附件 preparation.txt\"]')).find(e=>e.getClientRects().length)"
                    assertEquals("true", evaluate(web, "(()=>{const e=$remove;const r=e?.getBoundingClientRect();return Boolean(e&&!e.disabled&&getComputedStyle(e.parentElement).opacity==='1'&&r.width>=44&&r.height>=44)})()"))
                    screenshot(context, "new-conversation-preparing")
                    val hit = JSONObject(evaluate(web, "(()=>{const e=$remove;const r=e.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2;return JSON.stringify({x,y,viewport:innerWidth,hit:e.contains(document.elementFromPoint(x,y))})})()"))
                    assertTrue("visible button must own the touch hit target", hit.getBoolean("hit"))
                    val screenPoint = CompletableFuture<Pair<Float, Float>>()
                    web.post {
                        val location = IntArray(2); web.getLocationOnScreen(location)
                        val ratio = web.width.toDouble() / hit.getDouble("viewport")
                        screenPoint.complete(Pair((location[0] + hit.getDouble("x") * ratio).toFloat(), (location[1] + hit.getDouble("y") * ratio).toFloat()))
                    }
                    val (touchX, touchY) = screenPoint.get(5, TimeUnit.SECONDS)
                    val touchTime = android.os.SystemClock.uptimeMillis()
                    for (action in listOf(android.view.MotionEvent.ACTION_DOWN, android.view.MotionEvent.ACTION_UP)) {
                        val event = android.view.MotionEvent.obtain(touchTime, android.os.SystemClock.uptimeMillis(), action, touchX, touchY, 0)
                        event.source = android.view.InputDevice.SOURCE_TOUCHSCREEN
                        assertTrue(InstrumentationRegistry.getInstrumentation().uiAutomation.injectInputEvent(event, true))
                        event.recycle()
                    }
                    awaitUi(web, "actual visible remove touch", timeoutMs = 120000, predicate = "!document.querySelector('[aria-label=\"移除附件 preparation.txt\"]')")
                    awaitUi(web, "removing last pending attachment unblocks preparation", timeoutMs = 5000, predicate = "(()=>{const e=$visibleInput;return e&&!e.disabled&&!e.readOnly})()")
                    val draft = "发布前先核对会话恢复记录，再确认会议录音证据。"
                    evaluate(web, "(()=>{const e=$visibleInput;e.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSONObject.quote(draft)});e.dispatchEvent(new Event('input',{bubbles:true}));return true})()")
                    Thread.sleep(20000)
                    assertEquals(draft, evaluate(web, "($visibleInput).value"))
                    assertEquals("0", evaluate(web, "document.querySelectorAll('.agent-home-attachment').length"))
                    assertEquals(0, call(web, probe, "session.list", JSONObject().put("limit", 10)).getJSONArray("sessions").length())
                    screenshot(context, "new-conversation-prepared-draft-preserved")
                } catch (failure: Throwable) {
                    screenshot(context, "new-conversation-preparation-failure")
                    throw failure
                } finally { web.post { web.removeJavascriptInterface("keecoRealUiProbe") } }
            }
        } finally {
            TrustedHostHolder.release(isolated).get(60, TimeUnit.SECONDS)
            root.deleteRecursively()
            assertEquals(stamp, Pair(defaultDatabase.lastModified(), defaultDatabase.length()))
        }
    }

    @Test fun realComposerMemoryAndCompletion() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val port = InstrumentationRegistry.getArguments().getString("realModelPort")?.toIntOrNull()
        require(port != null && port in 1..65535) { "isolated authorized model relay required" }
        val config = Socket("10.0.2.2", port).use { socket ->
            socket.getOutputStream().write("GET /native-config HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".toByteArray())
            JSONObject(socket.getInputStream().bufferedReader().readText().substringAfter("\r\n\r\n"))
        }
        val root = File(context.codeCacheDir, "real-ui-${System.nanoTime()}").apply { mkdirs() }
        val isolated = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir(): File = File(root, "files").apply { mkdirs() }
            override fun getNoBackupFilesDir(): File = File(root, "no-backup").apply { mkdirs() }
        }
        val peer = TlsPeer(serverSslContext(), port)
        TrustedHostHolder.release(context).get(60, TimeUnit.SECONDS)
        val defaultDatabase = TrustedHostHolder.databaseFile(context)
        val defaultDatabaseStamp = Pair(defaultDatabase.lastModified(), defaultDatabase.length())
        try {
            val held = TrustedHostHolder.getOrCreate(isolated)
            held.host.engine.setConnectionFactoryForTest(testPinnedConnectionFactory())
            peer.start()
            TrustedHostHolder.requestStart(isolated)
            val readyDeadline = System.currentTimeMillis() + 30000
            while (TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY && System.currentTimeMillis() < readyDeadline) Thread.sleep(100)
            assertEquals(TrustedHostHolder.Readiness.READY, TrustedHostHolder.currentReadiness())
            val isolatedDatabase = TrustedHostHolder.databaseFile(isolated)
            assertTrue("trusted owner must open this fixture's isolated SQLite file", isolatedDatabase.isFile && isolatedDatabase.length() > 0)
            assertNotEquals(defaultDatabase.canonicalPath, isolatedDatabase.canonicalPath)
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                val installed = CompletableFuture<Pair<WebView, Probe>>()
                scenario.onActivity { activity ->
                    val web = activity.keeCoWebView ?: throw AssertionError("shared WebView absent")
                    val probe = Probe(); web.addJavascriptInterface(probe, "keecoRealUiProbe"); web.reload()
                    installed.complete(Pair(web, probe))
                }
                val (web, probe) = installed.get(20, TimeUnit.SECONDS)
                var fixtureSessionId: String? = null
                try {
                    awaitUi(web, "fresh shared renderer and bridge must load", predicate = "location.origin==='https://localhost' && typeof keecoRealUiProbe==='object' && typeof window.__keecoNativeBridge==='object' && document.readyState==='complete'")
                    val hostReadyDeadline = System.currentTimeMillis() + 30000
                    var hostVerified = false
                    while (System.currentTimeMillis() < hostReadyDeadline) {
                        val key = "nb-" + (++sequence).toString(16).padStart(32, '0')
                        val description = async(web, probe, "window.__keecoNativeBridge.request({kind:'request',protocol:{major:1,minor:15},key:'$key',operation:'host.describe',payload:null})")
                        hostVerified = description.optJSONObject("result")?.optJSONObject("capabilities")?.optBoolean("verified_mobile_runtime") == true
                        if (hostVerified) break
                        Thread.sleep(100)
                    }
                    assertTrue("native host must actually report verified before configuring resources", hostVerified)
                    val provider = call(web, probe, "model.provider.save", JSONObject().put("providerKey","isolated-real-ui").put("name","Authorized model").put("baseUrl","https://127.0.0.1:${peer.port}/v1").put("apiKey",config.getString("apiKey"))).getJSONObject("provider")
                    call(web, probe, "model.model.save", JSONObject().put("providerId",provider.getString("id")).put("modelId",config.getString("modelId")).put("displayName",config.getString("modelName")))
                    call(web, probe, "model.settings.save", JSONObject().put("defaultModelId",config.getString("modelId")))
                    val scopes = call(web, probe, "memory.scopes").getJSONArray("scopes")
                    val personal = (0 until scopes.length()).map { scopes.getJSONObject(it) }.first { it.getString("kind") == "personal" }
                    val memoryText = "我周四下午固定复盘，不安排新的会议。验证计划先列发布阻断条件，再列负责人和可核验的证据；未确认的负责人必须写待确认。"
                    call(web, probe, "memory.document.save", JSONObject().put("scope",JSONObject().put("kind","personal").put("id",personal.getString("id"))).put("commandId","real-ui-memory").put("memory",JSONObject().put("text",memoryText)).put("private",true))
                    val session = call(web, probe, "session.create", JSONObject().put("title","三天稳定性验证")) .getString("sessionId")
                    fixtureSessionId = session
                    evaluate(web, "window.__keecoOldUiDocument=true;location.href='/session/${session}';true")
                    awaitUi(web, "fresh session document and composer must be visible", predicate = "!window.__keecoOldUiDocument && location.pathname==='/session/${session}' && document.readyState==='complete' && document.querySelector('.sess-composer textarea, .sess-composer [contenteditable=true]')")
                    call(web, probe, "session.detail", JSONObject().put("sessionId", session).put("limit", 1000).put("pendingOnly", true))
                    call(web, probe, "session.items", JSONObject().put("sessionId", session).put("before", 9007199254740991L).put("limit", 40))
                    call(web, probe, "model.default.get", null)
                    android.util.Log.i("KeeCoRealUi", "preflight shared detail/items passed")
                    val prompt = "下周要让五位同事试用手机会议助手，只有两名工程师和周三到周五三天。请结合我的时间安排和决策习惯，给出简短验证计划，重点检查录音中断恢复和纪要的原文依据。不要凭空指定负责人，不要修改记忆。"
                    evaluate(web, "window.__keecoUiVisible=el=>Boolean(el && el.getClientRects().length && el.getBoundingClientRect().width>0 && el.getBoundingClientRect().height>0 && !el.closest('[hidden],[aria-hidden=true]') && getComputedStyle(el).visibility==='visible');true")
                    android.util.Log.i("KeeCoRealUi", "composer_geometry=" + evaluate(web, "JSON.stringify(Array.from(document.querySelectorAll('.sess-composer')).map(el=>({visible:window.__keecoUiVisible(el),width:el.getBoundingClientRect().width,height:el.getBoundingClientRect().height})))"))
                    if (InstrumentationRegistry.getArguments().getString("uiPreflightOnly") == "true") return@use
                    val visibleComposer = "Array.from(document.querySelectorAll('.unified-surface:not([hidden]) .sess-composer')).find(el=>window.__keecoUiVisible(el))"
                    val filled = evaluate(web, "(()=>{const el=($visibleComposer)?.querySelector('textarea,[contenteditable=true]');if(!window.__keecoUiVisible(el))return false;el.focus();if(el instanceof HTMLTextAreaElement){Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,${JSONObject.quote(prompt)});el.dispatchEvent(new Event('input',{bubbles:true}));}else{el.textContent=${JSONObject.quote(prompt)};el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:${JSONObject.quote(prompt)}}));}return true})()")
                    assertEquals("true", filled)
                    awaitUi(web, "composer send must be enabled", predicate = "window.__keecoUiVisible(($visibleComposer)?.querySelector('.agent-home-send:not(:disabled)'))")
                    android.util.Log.i("KeeCoRealUi", "before_send fixtureSession=$session path=" + evaluate(web, "location.pathname"))
                    evaluate(web, "($visibleComposer).querySelector('.agent-home-send:not(:disabled)').click();true")
                    val admissionDeadline = System.currentTimeMillis() + 15000
                    var admittedInputs = 0
                    var admittedPrompt = false
                    while (System.currentTimeMillis() < admissionDeadline) {
                        val detail = call(web, probe, "session.detail", JSONObject().put("sessionId", session))
                        admittedInputs = detail.optJSONArray("inputs")?.length() ?: 0
                        val inputs = detail.optJSONArray("inputs") ?: JSONArray()
                        admittedPrompt = (0 until inputs.length()).any { inputs.getJSONObject(it).optString("text") == prompt }
                        if (admittedInputs > 0) break
                        Thread.sleep(200)
                    }
                    android.util.Log.i("KeeCoRealUi", "composer_clicked inputCount=$admittedInputs")
                    android.util.Log.i("KeeCoRealUi", "after_send fixtureSession=$session path=" + evaluate(web, "location.pathname"))
                    if (admittedInputs == 0) {
                        val sessions = call(web, probe, "session.list", JSONObject().put("limit", 10)).getJSONArray("sessions")
                        val association = JSONArray()
                        for (index in 0 until sessions.length()) {
                            val id = sessions.getJSONObject(index).getString("sessionId")
                            val detail = call(web, probe, "session.detail", JSONObject().put("sessionId", id))
                            association.put(JSONObject().put("sessionId", id).put("inputCount", detail.optJSONArray("inputs")?.length() ?: 0))
                        }
                        android.util.Log.i("KeeCoRealUi", "fixture_session_association=$association")
                    }
                    assertTrue("composer click must admit the user's input before waiting for model output", admittedInputs > 0)
                    assertTrue("the owner must retain the complete submitted input", admittedPrompt)
                    awaitUi(web, "submitted input must appear in the shared timeline", predicate = "Array.from(document.querySelectorAll('.sess-message[data-role=\"user\"] .sess-message-bubble')).some(el=>window.__keecoUiVisible(el) && el.textContent.includes(${JSONObject.quote(prompt.take(40))}))")
                    val replyDeadline = System.currentTimeMillis() + 180000
                    var replyVisible = false
                    while (System.currentTimeMillis() < replyDeadline) {
                        replyVisible = evaluate(web, "Boolean(Array.from(document.querySelectorAll('.sess-memory-event summary')).some(el=>window.__keecoUiVisible(el)) && Array.from(document.querySelectorAll('.sess-message[data-role=agent] .sess-message-bubble')).some(el=>window.__keecoUiVisible(el) && el.textContent.trim()) && ($visibleComposer)?.querySelector('.agent-home-send')?.getAttribute('aria-label')==='发送')") == "true"
                        if (replyVisible) break
                        val approvalVisible = evaluate(web, "Array.from(document.querySelectorAll('button:not(:disabled)')).some(b=>window.__keecoUiVisible(b) && ['仅允许本次操作','仅本次允许','允许本次操作'].includes(b.textContent.trim()))") == "true"
                        if (approvalVisible) {
                            val detail = call(web, probe, "session.detail", JSONObject().put("sessionId",session))
                            val runId = detail.getJSONObject("liveRun").getString("runId")
                            val approvals = call(web, probe, "run.approvals", JSONObject().put("runId",runId)).getJSONArray("approvals")
                            val pendingReads = (0 until approvals.length()).map { approvals.getJSONObject(it) }.filter { it.optString("status") == "pending" }
                            assertTrue("only exact current-task memory reads are approved", pendingReads.isNotEmpty())
                            pendingReads.forEach { item ->
                                assertEquals("memory.read", item.getString("capabilityId"))
                                assertEquals(0, item.getJSONObject("arguments").length())
                            }
                            screenshot(context, "memory-read-approval")
                            evaluate(web, "Array.from(document.querySelectorAll('button:not(:disabled)')).find(b=>window.__keecoUiVisible(b) && ['仅允许本次操作','仅本次允许','允许本次操作'].includes(b.textContent.trim())).click();true")
                        }
                        Thread.sleep(250)
                    }
                    assertTrue("real memory event and assistant answer must render", replyVisible)
                    evaluate(web, "Array.from(document.querySelectorAll('.sess-memory-event summary')).find(el=>window.__keecoUiVisible(el)).click();true")
                    awaitUi(web, "memory event must load the authorized original document", predicate = "Array.from(document.querySelectorAll('.sess-memory-text')).some(el=>window.__keecoUiVisible(el) && el.textContent.includes('周四下午固定复盘'))")
                    evaluate(web, "Array.from(document.querySelectorAll('.sess-memory-text')).find(el=>window.__keecoUiVisible(el)).scrollIntoView({block:'center',behavior:'instant'});true")
                    awaitUi(web, "expanded memory must be in the screenshot viewport", predicate = "Array.from(document.querySelectorAll('.sess-memory-text')).some(el=>window.__keecoUiVisible(el) && el.getBoundingClientRect().top<innerHeight && el.getBoundingClientRect().bottom>0)")
                    screenshot(context, "memory-and-reply")
                    val terminalDeadline = System.currentTimeMillis() + 90000
                    var runSettled = false
                    while (System.currentTimeMillis() < terminalDeadline) {
                        val detail = call(web, probe, "session.detail", JSONObject().put("sessionId",session).put("pendingOnly",true))
                        val inputs = detail.getJSONArray("inputs")
                        val waitingInput = (0 until inputs.length()).any {
                            val input = inputs.getJSONObject(it)
                            input.optString("kind") in setOf("advance", "queue") && input.optString("status") in setOf("accepted", "attached", "queued")
                        }
                        runSettled = detail.has("liveRun") && detail.isNull("liveRun") && !waitingInput
                        if (runSettled) break
                        Thread.sleep(250)
                    }
                    assertTrue("the run must settle with no input waiting for execution", runSettled)
                    awaitUi(web, "terminal UI must restore send and dismiss header stop/status", predicate = "($visibleComposer)?.querySelector('.agent-home-send')?.getAttribute('aria-label')==='发送' && !Array.from(document.querySelectorAll('.sess-header-actions button')).some(b=>window.__keecoUiVisible(b) && b.textContent.trim()==='停止') && !Array.from(document.querySelectorAll('.sess-status')).some(el=>window.__keecoUiVisible(el) && ['处理中','等待执行'].includes(el.textContent.trim()))")
                    val alerts = evaluate(web, "Array.from(document.querySelectorAll('[role=alert]')).filter(el=>el.getBoundingClientRect().height>0).map(el=>el.textContent).join('|')")
                    assertEquals("no unsupported or failed cards in the normal conversation", "", alerts)
                    screenshot(context, "completed")
                    android.util.Log.i("KeeCoRealUi", "PASS composer submitted; actual memory provenance expanded; reply shown; terminal UI clean")
                } catch (failure: Throwable) {
                    fixtureSessionId?.let { id -> runCatching {
                        android.util.Log.e("KeeCoRealUi", "terminal_evidence=" + terminalEvidence(web, probe, id))
                    } }
                    val hostFailures = JSONArray()
                    held.host.settlements().filter { !it.ok }.takeLast(10).forEach { item ->
                        hostFailures.put(JSONObject().put("code", item.failureCode).put("detail", item.failureDetail))
                    }
                    android.util.Log.e("KeeCoRealUi", JSONObject().put("hostFailures", hostFailures)
                        .put("asyncFailure", held.host.engine.lastAsyncFailureForTest).toString())
                    screenshot(context, "failure")
                    val diagnostic = evaluate(web, "JSON.stringify({path:location.pathname,ready:document.readyState,bodyText:document.body?.innerText.slice(0,8000),controls:Array.from(document.querySelectorAll('textarea,button,[role=alert]')).map(el=>({tag:el.tagName,label:el.getAttribute('aria-label'),className:el.className,text:el.textContent.slice(0,100)}))})")
                    File(File(context.cacheDir,"real-conversation-ui-evidence"),"failure-dom.json").writeText(diagnostic)
                    throw failure
                } finally {
                    web.post { web.removeJavascriptInterface("keecoRealUiProbe") }
                }
            }
        } finally {
            TrustedHostHolder.release(isolated).get(60, TimeUnit.SECONDS)
            peer.stop(); root.deleteRecursively()
            assertEquals("fixture must not write the default app database", defaultDatabaseStamp, Pair(defaultDatabase.lastModified(), defaultDatabase.length()))
        }
    }

    private fun pem(name: String): ByteArray {
        val context = InstrumentationRegistry.getInstrumentation().context
        val id = context.resources.getIdentifier(name,"raw",context.packageName)
        require(id != 0)
        val text = context.resources.openRawResource(id).bufferedReader().use { it.readText() }
        return android.util.Base64.decode(text.lineSequence().filter { !it.startsWith("-----") && it.isNotBlank() }.joinToString(""), android.util.Base64.DEFAULT)
    }
    private fun certificate() = CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(pem("keeco_test_tls_cert"))) as X509Certificate
    private fun serverSslContext(): SSLContext {
        val key = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(pem("keeco_test_tls_key")))
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null,null); setKeyEntry("test",key,CharArray(0),arrayOf(certificate())) }
        val managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store,CharArray(0)) }
        return SSLContext.getInstance("TLS").apply { init(managers.keyManagers,null,null) }
    }
    private fun testPinnedConnectionFactory(): TrustedQuickJsEngine.ConnectionFactory {
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null,null); setCertificateEntry("test",certificate()) }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
        val ssl = SSLContext.getInstance("TLS").apply { init(null,managers.trustManagers,null) }
        return TrustedQuickJsEngine.ConnectionFactory { uri -> (uri.toURL().openConnection() as HttpsURLConnection).apply { sslSocketFactory = ssl.socketFactory } }
    }
    private class TlsPeer(ssl: SSLContext, private val destination: Int) {
        private val server = ssl.serverSocketFactory.createServerSocket(0,8,InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        val port get() = server.localPort
        private val closed = AtomicBoolean(false)
        private val sockets = CopyOnWriteArrayList<SSLSocket>()
        fun start() { thread(isDaemon=true) { while(!closed.get()) {
            val socket = try { server.accept() as SSLSocket } catch (_: Exception) { return@thread }
            sockets.add(socket)
            thread(isDaemon=true) { try { Socket("10.0.2.2",destination).use { relay ->
                thread(isDaemon=true) { try { socket.inputStream.copyTo(relay.getOutputStream()); relay.shutdownOutput() } catch (_: Exception) {} }
                relay.getInputStream().copyTo(socket.outputStream)
            } } catch (_: Exception) {} finally { runCatching { socket.close() } } }
        } } }
        fun stop() { closed.set(true); runCatching { server.close() }; sockets.forEach { runCatching { it.close() } } }
    }
}
