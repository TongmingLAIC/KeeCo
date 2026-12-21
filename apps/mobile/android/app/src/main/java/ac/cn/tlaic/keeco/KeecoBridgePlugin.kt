package ac.cn.tlaic.keeco

import android.content.Intent
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.Plugin
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayInputStream

/** Outcome of trying to push one back intent to the page. */
internal enum class BackPushOutcome {
    /** The intent was posted to the verified main frame's channel. */
    PUSHED,
    /** A document is loaded but never spoke on the channel: UNKNOWN. */
    PAGE_WITHOUT_CHANNEL,
    /**
     * A main-frame navigation started but no document committed yet
     * (initial load, reload): the page's state is UNKNOWN, so the press is
     * neither deliverable nor provably unowned — preserve, never exit.
     */
    PAGE_LOADING,
    /** No main-frame navigation EVER started on this channel: no UI owner can exist. */
    NO_LOADED_PAGE
}

/** Main-frame document lifecycle observed by the hardened WebViewClient. */
internal enum class MainFrameLoadState {
    /** No navigation has started since the channel was (re)installed. */
    NEVER_STARTED,
    /** A main-frame navigation started; no document committed yet. */
    LOADING,
    /** A main-frame document is committed. */
    LOADED
}

/**
 * KeeCo named WebView boundary (phase 4).
 *
 * Registered as an INITIAL plugin from MainActivity BEFORE super.onCreate()
 * (which itself preflights the required WebView features fail-closed — a
 * plugin load() exception can be swallowed by Capacitor's registration, so
 * the reliable gate lives in the activity). This load() runs inside the
 * Bridge constructor — after the core plugins loaded their interfaces,
 * before the FIRST page load. It then:
 *
 *  - fails closed when WebMessageListener or DOCUMENT_START_SCRIPT is
 *    missing (redundant with the activity preflight, honest on its own);
 *  - removes the generic Capacitor plugin transport (the "androidBridge"
 *    WebMessageListener or JS interface) so EVERY standard plugin call —
 *    including WebView's serverpath mutation, CapacitorCookies and
 *    CapacitorHttp — is uncallable at the transport level, not merely
 *    disabled in JS;
 *  - disables unsafe file/content access and mixed content;
 *  - clears any stale persisted WebView deploy path;
 *  - installs the hardened WebViewClient (reserved Capacitor file/content
 *    routes, encoded traversal, and every non-local subresource denied
 *    BEFORE the local server; a ServiceWorkerClient guard denies non-local
 *    origins in SW context too; external top-level navigation is mediated
 *    — actual user gesture, main frame, not a redirect — by opening the
 *    user's chosen handler OUTSIDE the app) and the hardened
 *    WebChromeClient SSL policy is inherited from Capacitor's default (no
 *    certificate error override exists here to weaken);
 *  - installs the ONE named channel "keecoChannel", restricted to the
 *    EXACT local origin https://localhost (scheme https, host localhost,
 *    DEFAULT port only — not 127.0.0.1, not any port) and main frames
 *    only, with a bounded operation catalog (host.describe / host.events).
 *
 * The page-facing carrier (window.__keecoNativeBridge) is injected at
 * document start by a fixed shim (CARRIER_SHIM); the shim is the only code
 * the page sees and it contains no data.
 */
@CapacitorPlugin(name = "KeeCoBridge")
class KeecoBridgePlugin : Plugin() {

    companion object {
        const val CHANNEL_NAME = "keecoChannel"

        /**
         * The EXACT local origin: https scheme, localhost host, default
         * port. Capacitor's local server serves here and nothing else is
         * the local origin — not 127.0.0.1, not a non-default port.
         */
        const val LOCAL_ORIGIN = "https://localhost"

        private const val MAX_ENVELOPE_BYTES = 256 * 1024

        /** Origin rules are plain strings per androidx.webkit API. */
        private val ALLOWED_ORIGIN_RULES = setOf(LOCAL_ORIGIN)

        /** Bridge replies (including async trusted-account settlements) post here. */
        private val replyHandler = android.os.Handler(android.os.Looper.getMainLooper())

        /**
         * Main-frame DOCUMENT state, fenced per generation AND per WebView
         * instance: the generation bumps on every actual main-frame
         * navigation (reload or document load; in-app SPA route changes do
         * NOT bump it) and again whenever the channel is installed on a new
         * WebView or detached from a dying one — so a recreation's fresh
         * load fences the previous instance's proxy, and a DESTROYED
         * instance's late detach (onDestroy can run after the replacement's
         * onCreate) can never wipe the replacement's state. The load state
         * distinguishes "never any UI" from "loading" (the back adapter
         * must never treat a loading page as provably unowned). The reply
         * proxy is earned only by the CURRENT generation's verified main
         * frame and cleared BEFORE the new frame may earn its own.
         */
        private val frameStateLock = Any()
        private var channelWebView: WebView? = null
        private var frameGeneration = 0L
        private val frameTransfers = NativeResultTransferFrames()

        private var mainFrameLoadState = MainFrameLoadState.NEVER_STARTED
        private var mainFrameReplyProxy: JavaScriptReplyProxy? = null

        /** The host's last insets-derived IME visibility, if any was observed. */
        private var lastImeOpen: Boolean? = null

        internal fun currentFrameGeneration(): Long =
            synchronized(frameStateLock) { frameGeneration }

        /** Instrumented-test read of the main-frame document lifecycle. */
        internal fun mainFrameLoadStateForTest(): MainFrameLoadState =
            synchronized(frameStateLock) { mainFrameLoadState }

        /**
         * The channel is being installed on a WebView (a fresh Bridge
         * instance — app start or activity recreation): fence EVERYTHING
         * the previous instance left behind (generation, load state, proxy)
         * and cancel any pending back intent as UNKNOWN. The previous
         * instance's late lifecycle events are no-ops against this state.
         */
        private fun onChannelInstalled(webView: WebView) {
            synchronized(frameStateLock) {
                channelWebView = webView
                frameGeneration += 1
                mainFrameLoadState = MainFrameLoadState.NEVER_STARTED
                mainFrameReplyProxy = null
            }
            frameTransfers.advance(currentFrameGeneration())
            KeecoBackNavigation.onFrameGenerationChanged()
        }

        /**
         * The owning activity is being destroyed. Instance-scoped: a detach
         * for a WebView that is no longer the channel's (the replacement
         * already installed itself) changes nothing; a real last detach
         * clears the proxy and load state so nothing can push to a dead
         * frame, and cancels pending intents as UNKNOWN. The identity check
         * and the fencing run in ONE lock hold — a concurrent install must
         * never be fenced by a stale detach landing between the two.
         */
        @JvmName("onWebViewDetached")
        internal fun onWebViewDetached(webView: WebView?) {
            val fenced = synchronized(frameStateLock) {
                val current = channelWebView ?: return@synchronized false
                if (webView !== null && current !== webView) return@synchronized false
                channelWebView = null
                frameGeneration += 1
                mainFrameLoadState = MainFrameLoadState.NEVER_STARTED
                mainFrameReplyProxy = null
                true
            }
            if (fenced) {
                frameTransfers.advance(currentFrameGeneration())
                KeecoBackNavigation.onFrameGenerationChanged()
            }
        }

        /**
         * Called by the hardened WebViewClient when an actual main-frame
         * navigation STARTS: fence the generation, drop the old frame's
         * proxy, record LOADING (unknown state — never "no UI"), and cancel
         * any pending back intent as UNKNOWN (its consulted document is
         * going away).
         */
        private fun onMainFrameNavigationStarted(view: WebView) {
            synchronized(frameStateLock) {
                if (channelWebView !== view) return
                frameGeneration += 1
                mainFrameLoadState = MainFrameLoadState.LOADING
                mainFrameReplyProxy = null
            }
            frameTransfers.advance(currentFrameGeneration())
            KeecoBackNavigation.onFrameGenerationChanged()
        }

        /** Called when the (main-frame) document finished committing. */
        private fun onMainFrameLoadFinished(view: WebView) {
            synchronized(frameStateLock) {
                if (channelWebView === view) mainFrameLoadState = MainFrameLoadState.LOADED
            }
        }

        /** Called from onPostMessage AFTER the exact origin/main-frame checks. */
        private fun onVerifiedMainFrameMessage(proxy: JavaScriptReplyProxy) {
            val snapshotIme: Boolean?
            synchronized(frameStateLock) {
                mainFrameReplyProxy = proxy
                snapshotIme = lastImeOpen
            }
            // A fresh document earns the channel: immediately push the IME
            // SNAPSHOT so a rotated/reloaded page knows the CURRENT keyboard
            // state instead of waiting for the next transition.
            if (snapshotIme != null) pushImeVisibility(snapshotIme)
        }

        /**
         * One typed host-initiated push, posted only if the captured
         * (generation, proxy) pair is STILL current when the runnable runs:
         * a navigation, reload, recreation or detach that happened in
         * between invalidates the queued delivery — an event an invalidated
         * frame would have received must never be delivered at all.
         */
        private fun postPush(envelope: String, generation: Long, proxy: JavaScriptReplyProxy) {
            replyHandler.post {
                val stillCurrent = synchronized(frameStateLock) {
                    frameGeneration == generation && mainFrameReplyProxy === proxy
                }
                if (!stillCurrent) return@post
                try {
                    proxy.postMessage(envelope)
                } catch (_: Exception) {
                    // The frame went away mid-push; the deadline records
                    // UNKNOWN — never an exit.
                }
            }
        }

        /**
         * Pushes ONE typed hardware-back intent to the verified main frame in
         * the shim's fixed event shape (`__keecoEvent`), so it lands in the
         * page's carrier.onEvent listeners — the same receive path every
         * other host-initiated message uses. `issuedAt` (epoch ms) lets the
         * page refuse intents older than the shared decision window. The
         * queued delivery re-checks the pending intent, the generation and
         * the proxy identity BEFORE the page ever sees it. The outcomes are
         * the adapter's to classify (fail-closed vs UNKNOWN).
         */
        internal fun pushBackIntent(requestId: String): BackPushOutcome {
            val proxy: JavaScriptReplyProxy?
            val generation: Long
            val loadState: MainFrameLoadState
            synchronized(frameStateLock) {
                proxy = mainFrameReplyProxy
                generation = frameGeneration
                loadState = mainFrameLoadState
            }
            when (loadState) {
                MainFrameLoadState.NEVER_STARTED -> return BackPushOutcome.NO_LOADED_PAGE
                MainFrameLoadState.LOADING -> return BackPushOutcome.PAGE_LOADING
                MainFrameLoadState.LOADED -> Unit
            }
            if (proxy == null) return BackPushOutcome.PAGE_WITHOUT_CHANNEL
            val event = org.json.JSONObject()
                .put("kind", "navigation.back")
                .put("requestId", requestId)
                .put("issuedAt", System.currentTimeMillis())
            replyHandler.post {
                // The press may have been invalidated (deadline, reload,
                // pause) between the decision to push and delivery: an
                // expired intent must not reach the page at all.
                if (!KeecoBackNavigation.isBackIntentCurrent(requestId)) return@post
                postPush(org.json.JSONObject().put("__keecoEvent", event).toString(), generation, proxy)
            }
            return BackPushOutcome.PUSHED
        }

        /**
         * Reports/pushes the host's insets-derived IME visibility (bridge
         * v1.4 `ime.visibility`). Called by the activity's insets listener
         * on every change; the push rides the SAME verified-main-frame
         * channel and generation fencing as every other host push (a
         * keyboard snapshot is state, not a decision — it is safe to
         * deliver whenever the frame is still the current one).
         */
        // @JvmName defeats the JVM name-mangling of `internal` members so the
        // activity's JAVA code can call Companion.reportImeVisibility exactly
        // as Kotlin does — a deliberate same-package bridge, NOT a JavaScript
        // interface: this stays unreachable from the WebView.
        @JvmName("reportImeVisibility")
        internal fun reportImeVisibility(open: Boolean) {
            val changed = synchronized(frameStateLock) {
                val was = lastImeOpen
                lastImeOpen = open
                was != open
            }
            if (changed) pushImeVisibility(open)
        }

        private fun pushImeVisibility(open: Boolean) {
            pushEvent(org.json.JSONObject().put("kind", "ime.visibility").put("open", open))
        }

        internal fun pushSessionChange(preview: Boolean) {
            pushEvent(org.json.JSONObject().put("kind", if (preview) "session.preview" else "session.changed"))
        }

        internal fun pushTodoOpened() {
            pushEvent(org.json.JSONObject().put("kind", "todo.opened"))
        }

        internal fun pushShareAvailable() {
            pushEvent(org.json.JSONObject().put("kind", "share.available"))
        }

        internal fun pushAssistantAvailable() {
            pushEvent(org.json.JSONObject().put("kind", "assistant.available"))
        }

        internal fun pushSystemEntry(view: WebView?, detail: String, remaining: Long): Boolean {
            // The relay runs on the main thread. Only deliver to the already verified, loaded document.
            val proxy = synchronized(frameStateLock) {
                if (view == null || channelWebView !== view || mainFrameLoadState != MainFrameLoadState.LOADED)
                    return false
                mainFrameReplyProxy ?: return false
            }
            val event = org.json.JSONObject().put("kind", "launcher.entry").put("detail", detail)
                .put("until", System.currentTimeMillis() + remaining)
            return runCatching { proxy.postMessage(org.json.JSONObject().put("__keecoEvent", event).toString()) }.isSuccess
        }

        private fun pushEvent(event: org.json.JSONObject) {
            val proxy: JavaScriptReplyProxy?
            val generation: Long
            synchronized(frameStateLock) {
                proxy = mainFrameReplyProxy
                generation = frameGeneration
            }
            if (proxy == null) return
            postPush(org.json.JSONObject().put("__keecoEvent", event).toString(), generation, proxy)
        }

        /**
         * Fixed document-start carrier shim. No data, no capability claims:
         * it only forwards bounded JSON strings over the named channel.
         */
        private val CARRIER_SHIM = """
            (function () {
              'use strict';
              if (window.__keecoNativeBridge) return;
              var pending = {};
              var listeners = [];
              var cleanupSequence = 0;
              var pendingEntry;
              function systemEntry(entry) {
                if (['draftPhoto', 'draftPhotos', 'draftFile'].indexOf(entry.detail) < 0) return;
                pendingEntry = entry;
                var tries = 0;
                function deliver() {
                  if (pendingEntry !== entry || Date.now() >= entry.until || ++tries > 100) return;
                  if (!document.hidden && !window.dispatchEvent(new CustomEvent('keeco:system-entry', {
                    cancelable: true, detail: entry.detail
                  }))) {
                    pendingEntry = null;
                    return;
                  }
                  setTimeout(deliver, 200);
                }
                deliver();
              }
              document.addEventListener('visibilitychange', function () {
                if (document.hidden) pendingEntry = null;
              });
              window.__keecoNativeBridge = {
                changeHints: true,
                request: function (envelope) {
                  return new Promise(function (resolve, reject) {
                    try {
                      var key = envelope && envelope.key;
                      if (!key) {
                        reject(new Error('mobile_bridge_malformed_envelope'));
                        return;
                      }
                      pending[key] = { resolve: resolve, reject: reject };
                      keecoChannel.postMessage(JSON.stringify(envelope));
                    } catch (e) {
                      reject(e);
                    }
                  });
                },
                cancel: function (key) {
                  var waiter = pending[key];
                  if (waiter) {
                    delete pending[key];
                    waiter.reject(new Error('mobile_bridge_cancelled_locally'));
                  }
                },
                onEvent: function (listener) {
                  listeners.push(listener);
                  return function () {
                    var at = listeners.indexOf(listener);
                    if (at >= 0) listeners.splice(at, 1);
                  };
                }
              };
              keecoChannel.onmessage = function (message) {
                var raw = message && message.data;
                if (typeof raw !== 'string') return;
                var parsed;
                try { parsed = JSON.parse(raw); } catch (e) { return; }
                if (parsed && parsed.__keecoEvent) {
                  if (parsed.__keecoEvent.kind === 'launcher.entry') {
                    systemEntry(parsed.__keecoEvent);
                    return;
                  }
                  if (parsed.__keecoEvent.kind === 'share.available') {
                    window.dispatchEvent(new Event('keeco:share-available'));
                    return;
                  }
                  if (parsed.__keecoEvent.kind === 'assistant.available') {
                    window.dispatchEvent(new Event('keeco:assistant-available'));
                    return;
                  }
                  listeners.slice().forEach(function (listener) {
                    try { listener(parsed.__keecoEvent); } catch (error) {}
                  });
                  return;
                }
                if (parsed && parsed.key && pending[parsed.key]) {
                  var waiter = pending[parsed.key];
                  delete pending[parsed.key];
                  waiter.resolve(parsed);
                } else if (parsed && parsed.kind === 'result' && parsed.result && parsed.result.kind === 'keeco.result-transfer') {
                  // The native host already verified the descriptor's source binding.
                  // A cancelled UI waiter must not strand its completed snapshot.
                  cleanupSequence++;
                  var cleanupKey = 'nb-c1ea00000000000000000000' + ('00000000' + cleanupSequence.toString(16)).slice(-8);
                  keecoChannel.postMessage(JSON.stringify({kind:'request',protocol:{major:1,minor:15},key:cleanupKey,operation:'result.release',payload:{transferId:parsed.result.transferId,sourceCallId:parsed.result.sourceCallId}}));
                }
              };
            })();
        """.trimIndent()

        /** The EXACT local origin check, from the platform's own values. */
        internal fun isExactLocalOrigin(origin: Uri): Boolean =
            origin.scheme?.lowercase() == "https" &&
                origin.host == "localhost" &&
                origin.port == -1 // default port only

        /** Reserved Capacitor file/content proxy routes. */
        internal fun isReservedRoute(url: Uri): Boolean {
            val path = url.path ?: ""
            return path.startsWith("/_capacitor_file_/") || path.startsWith("/_capacitor_content_/")
        }

        internal fun deniedResponse(): WebResourceResponse =
            WebResourceResponse(
                "text/plain",
                "utf-8",
                403,
                "Denied",
                emptyMap(),
                ByteArrayInputStream(ByteArray(0))
            )
    }

    override fun load() {
        super.load()
        val bridge = this.bridge ?: throw startupFailure("the Capacitor bridge is missing")
        val webView = bridge.webView ?: throw startupFailure("the Capacitor WebView is missing")

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            throw startupFailure(
                "this Android WebView cannot host the KeeCo named channel safely " +
                    "(WebMessageListener unsupported); refusing to start"
            )
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            throw startupFailure(
                "this Android WebView cannot inject the carrier at document start; " +
                    "refusing to start"
            )
        }

        // 1. Kill the generic plugin transport entirely. Capacitor 8 prefers a
        //    "androidBridge" WebMessageListener; older paths use a JS interface.
        //    Removing it makes every standard plugin call uncallable.
        try {
            WebViewCompat.removeWebMessageListener(webView, "androidBridge")
        } catch (_: Exception) {
            // Not installed on this path; the interface removal below covers it.
        }
        webView.removeJavascriptInterface("androidBridge")
        webView.removeJavascriptInterface("CapacitorCookiesAndroidInterface")
        webView.removeJavascriptInterface("CapacitorHttpAndroidInterface")

        // 2. WebView hardening.
        val settings: WebSettings = webView.settings
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.allowUniversalAccessFromFileURLs = false
        settings.allowFileAccessFromFileURLs = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.savePassword = false
        // 3. Stale persisted deploy path must never survive a hardening.
        bridge.context
            .getSharedPreferences("CapWebViewSettings", android.content.Context.MODE_PRIVATE)
            .edit()
            .remove("serverBasePath")
            .apply()

        // 4. Hardened request/navigation interception, applied before the
        //    first page load (Bridge applies its client at loadWebView time).
        bridge.setWebViewClient(HardenedWebViewClient(bridge))

        // 4b. Service worker context guard: deny non-local interception,
        // reserved Capacitor file/content routes, file/content schemes and
        // encoded traversal in the SW context too
        // (resolveServiceWorkerRequests is false in config; this is the
        // explicit belt-and-braces platform check via the compat API).
        if (WebViewFeature.isFeatureSupported(
                WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST
            )
        ) {
            androidx.webkit.ServiceWorkerControllerCompat.getInstance()
                .setServiceWorkerClient(
                    object : androidx.webkit.ServiceWorkerClientCompat() {
                        override fun shouldInterceptRequest(
                            request: WebResourceRequest
                        ): WebResourceResponse? {
                            val url = request.url
                            val scheme = url.scheme?.lowercase()
                            if (scheme == "file" || scheme == "content") return deniedResponse()
                            if (!isExactLocalOrigin(url)) return deniedResponse()
                            if (isReservedRoute(url)) return deniedResponse()
                            val decoded = try {
                                Uri.decode(url.toString())
                            } catch (_: Exception) {
                                return deniedResponse()
                            }
                            if (decoded.contains("..") ||
                                decoded.contains("%2e") || decoded.contains("%2E")
                            ) {
                                return deniedResponse()
                            }
                            return null
                        }
                    }
                )
        }

        // 5. The ONE named channel, exact origin, main frames only. Installing
        //    it on THIS WebView fences whatever a previous instance/channel
        //    left behind (state, proxy, generation) BEFORE this frame loads.
        onChannelInstalled(webView)
        (activity as? MainActivity)?.codeScanner?.install(webView)
        WebViewCompat.addWebMessageListener(
            webView,
            CHANNEL_NAME,
            ALLOWED_ORIGIN_RULES,
            object : WebViewCompat.WebMessageListener {
                override fun onPostMessage(
                    view: WebView,
                    message: WebMessageCompat,
                    sourceOrigin: Uri,
                    isMainFrame: Boolean,
                    jsReplyProxy: JavaScriptReplyProxy
                ) {
                    // Trust NO JS-provided claim: origin AND frame are checked
                    // from the platform's own values here, never the payload.
                    if (!isExactLocalOrigin(sourceOrigin) || !isMainFrame) return
                    if (!synchronized(frameStateLock) { channelWebView === view }) return
                    // A message that passed the checks earns the push proxy
                    // for native-initiated pushes (see pushBackIntent).
                    onVerifiedMainFrameMessage(jsReplyProxy)
                    val raw = message.data ?: return
                    if (raw.length > MAX_ENVELOPE_BYTES) {
                        jsReplyProxy.postMessage(
                            KeecoNativeBridge.failureResponse(
                                null,
                                "mobile_bridge_envelope_too_large"
                            )
                        )
                        return
                    }
                    // Account operations settle asynchronously on the trusted
                    // host's queue; the reply proxy is handed to the handler
                    // and every answer (sync or async) is posted through the
                    // SAME serialization on the UI thread.
                    val documentGeneration = currentFrameGeneration()
                    val invokeTrusted = ac.cn.tlaic.keeco.trusted.TrustedHostHolder.captureInvoker()
                    KeecoNativeBridge.handleMessage(raw, invokeTrusted, update = { action, respond ->
                        KeecoAppUpdate.handle(activity, action, { documentGeneration == currentFrameGeneration() }, respond)
                    }) { response ->
                        replyHandler.post {
                            // Only canonical native responses can carry transfer bookkeeping.
                            // Never pre-filter the caller's JSON, which can contain escaped keys.
                            val outer = if (response.contains("\"keeco.result-transfer\"") || response.contains("\"released\""))
                                runCatching { org.json.JSONObject(response) }.getOrNull()
                            else null
                            val result = outer?.optJSONObject("result")
                            if (outer?.optString("kind") == "result" && result?.optBoolean("released", false) == true) {
                                val request = runCatching { org.json.JSONObject(raw) }.getOrNull()
                                if (request?.optString("operation") == "result.release")
                                    request.optJSONObject("payload")?.let { frameTransfers.forget(it.optString("transferId"), it.optString("sourceCallId")) }
                            }
                            val descriptor = result?.takeIf { it.optString("kind") == "keeco.result-transfer" }
                            if (descriptor != null && !frameTransfers.observe(documentGeneration, descriptor.optString("transferId"), descriptor.optString("sourceCallId")) {
                                invokeTrusted?.invoke("result.release", ac.cn.tlaic.keeco.trusted.TrustedWire.write(mapOf("transferId" to descriptor.optString("transferId"), "sourceCallId" to descriptor.optString("sourceCallId"))))
                            }) return@post
                            if (documentGeneration != currentFrameGeneration()) return@post
                            try { jsReplyProxy.postMessage(response) }
                            catch (_: Exception) {
                                descriptor?.let { frameTransfers.abandon(it.optString("transferId"), it.optString("sourceCallId")) }
                            }
                        }
                    }
                }
            }
        )

        // 6. Carrier shim at document start (feature preflighted above).
        WebViewCompat.addDocumentStartJavaScript(webView, CARRIER_SHIM, ALLOWED_ORIGIN_RULES)
    }

    private fun startupFailure(detail: String): IllegalStateException =
        IllegalStateException("KeeCo startup failure: $detail")

    /** Hardened interception: reserved routes and foreign subresources die here. */
    private class HardenedWebViewClient(bridge: Bridge) : BridgeWebViewClient(bridge) {

        /**
         * An actual MAIN-FRAME navigation started (SPA route changes do not
         * reach this callback): fence the document generation, drop the old
         * frame's reply proxy and cancel any pending back intent as UNKNOWN.
         */
        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            super.onPageStarted(view, url, favicon)
            onMainFrameNavigationStarted(view)
        }

        /** The document committed; from here a loaded page exists to consult. */
        override fun onPageFinished(view: WebView, url: String) {
            super.onPageFinished(view, url)
            onMainFrameLoadFinished(view)
        }

        override fun shouldOverrideUrlLoading(
            view: WebView,
            request: WebResourceRequest
        ): Boolean {
            val url = request.url
            val scheme = url.scheme?.lowercase() ?: return true
            val isLocal = isExactLocalOrigin(url)
            if (isLocal && !request.isForMainFrame) return false
            if (isLocal) {
                // Top-level navigation INSIDE the local origin is ours.
                return if (isReservedRoute(url)) {
                    true
                } else {
                    super.shouldOverrideUrlLoading(view, request)
                }
            }
            if (scheme == "http" || scheme == "https") {
                // Mediated external navigation: only an ACTUAL user gesture
                // on the main frame that is not a redirect is opened
                // OUTSIDE the app via the user's chosen handler; the
                // WebView never loads it. Iframes, redirects and
                // programmatic navigations never qualify.
                if (request.isForMainFrame && request.hasGesture() && !request.isRedirect) {
                    try {
                        view.context.startActivity(
                            Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        )
                    } catch (_: android.content.ActivityNotFoundException) {
                        // No handler for this scheme/host: still never loaded
                        // in the WebView; the denial below stands.
                    }
                }
                return true
            }
            return true // file:, content:, intent:, javascript:, and friends: denied
        }

        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest
        ): WebResourceResponse? {
            if (isDeniedSubresource(request.url, request.isForMainFrame)) {
                return deniedResponse()
            }
            return super.shouldInterceptRequest(view, request)
        }

        /**
         * Everything the local UI needs is served from the exact origin
         * https://localhost by the packaged assets. Any other scheme/host,
         * non-default port, any encoded traversal, any reserved Capacitor
         * file/content route is denied BEFORE the local server is consulted.
         */
        private fun isDeniedSubresource(url: Uri, isMainFrame: Boolean): Boolean {
            if (!isExactLocalOrigin(url)) return true
            if (isReservedRoute(url)) return true
            val decoded = try {
                Uri.decode(url.toString())
            } catch (_: Exception) {
                return true
            }
            if (decoded.contains("..") || decoded.contains("%2e") || decoded.contains("%2E")) {
                return true
            }
            return false
        }
    }
}
