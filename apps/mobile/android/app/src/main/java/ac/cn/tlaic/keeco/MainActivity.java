package ac.cn.tlaic.keeco;

import ac.cn.tlaic.keeco.trusted.TrustedHostHolder;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import android.widget.Button;

import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.BridgeActivity;

/**
 * KeeCo main activity.
 *
 * The two WebView features the hardened boundary REQUIRES —
 * WEB_MESSAGE_LISTENER and DOCUMENT_START_SCRIPT — are checked at EVERY
 * startup, before the Bridge is built (minSdk 24 guarantees nothing about
 * any vendor WebView's actual capability). The check stays fail-closed; only
 * its response changed, from an unhandled IllegalStateException to a native
 * compatibility notice.
 *
 * Where the gate sits: BridgeActivity constructs the Bridge — the WebView,
 * its WebViewClient and every plugin transport — at the END of onCreate via
 * the protected load() hook, and every superclass lifecycle callback is
 * null-safe without a bridge (its own layout-failure path even returns
 * BEFORE load(), so a bridge-less activity is an anticipated superclass
 * state, not an error). MainActivity overrides load() as the gate: on an
 * unsupported system WebView it never calls super.load(), so NO bridge,
 * channel, carrier or generic Capacitor transport ever comes into
 * existence and no app content loads — the compatibility notice replaces
 * the superclass's default layout (whose inflation momentarily created a
 * bare, never-configured and never-loaded WebView view object). Because
 * the superclass can also return from that layout-failure catch WITHOUT
 * calling load() at all, onCreate re-checks for a bridge after
 * super.onCreate() and installs the same notice on ANY bridge-less path;
 * the notice installer is idempotent. The feature check itself can throw
 * when the WebView provider is missing or broken — that state is exactly
 * "unsupported" and fails closed into the notice, never into a crash. The
 * notice's only actions are system-owned settings screens: no store, no
 * sideload, no vendor assumption.
 *
 * The hardened boundary plugin is registered before super.onCreate() so it
 * lands in the Bridge's initial plugin list (supported path, unchanged):
 * its load() then runs inside the Bridge constructor — after the core
 * plugin interfaces exist, BEFORE the first page load — where removing the
 * generic plugin transport and adding the named channel actually takes
 * effect.
 *
 * Lifecycle (ALL asynchronous — the UI thread never blocks on the engine):
 *  - the first supported UI starts the process-owned host. Alarm and
 *    notification receivers have no need for a JS engine or an owner session;
 *  - pausing suspends admission (immediate gate; real work awaited on the
 *    serialized lifecycle coordinator);
 *  - resuming resumes the engine and REVALIDATES the session, converging
 *    to the actual state (including after a finish/relaunch in the same
 *    process);
 *  - finishing KEEPS the suspended host — authority and persisted identity
 *    are preserved for the next launch; nothing destructive runs here.
 */
public class MainActivity extends BridgeActivity {
    private final KeecoCodeScanner codeScanner = new KeecoCodeScanner(this);
    public KeecoCodeScanner getCodeScanner() { return codeScanner; }

    private boolean imeInsetsObserved = false;
    private boolean webViewCapable = false;
    private boolean compatibilityNoticeShown = false;
    private boolean shareReceiverReady = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        webViewCapable = hasRequiredWebViewFeatures();
        if (webViewCapable && !TrustedHostHolder.INSTANCE.isHeld()) {
            TrustedHostHolder.requestStart(this);
        }
        registerPlugin(KeecoBridgePlugin.class);
        super.onCreate(savedInstanceState);
        KeecoDeviceFacilities.attach(this);
        // BridgeActivity.load already invokes onNewIntent with the launch intent, even on recreation.
        shareReceiverReady = bridge != null;
        if (shareReceiverReady && savedInstanceState == null) KeecoDeviceFacilities.share(this, getIntent());
        ac.cn.tlaic.keeco.trusted.TodoReminders.captureOpen(this, getIntent());
        if (!webViewCapable || bridge == null) {
            // load() normally swaps in the notice during super.onCreate(),
            // but the superclass can also return from its layout-failure
            // catch WITHOUT ever calling load() — so onCreate re-checks:
            // ANY bridge-less path installs the notice (idempotently) and
            // nothing below may assume a bridge, a WebView or a page exists.
            showWebViewCompatibilityNotice();
            return;
        }
        bridge.getWebView().setWebChromeClient(new com.getcapacitor.BridgeWebChromeClient(bridge) {
            @Override public void onPermissionRequest(android.webkit.PermissionRequest request) {
                String[] resources = request.getResources();
                android.net.Uri origin = request.getOrigin();
                if (!"https".equals(origin.getScheme()) || !"localhost".equals(origin.getHost()) || origin.getPort() != -1 || origin.getUserInfo() != null || resources.length != 1 ||
                    !android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0])) {
                    request.deny(); return;
                }
                super.onPermissionRequest(request);
            }
        });
        // Hardware BACK consults the page's topmost overlay over the named
        // channel (v1.4: typed intents with issuedAt + ime.visibility pushes)
        // before falling back to the platform default; the adapter registers
        // its lifecycle-aware callback after the bridge and the channel
        // exist. IME dismissal is handled by the system before the callback,
        // so the keyboard always closes first (on-device confirmation of the
        // full ordering, predictive back included, is still pending).
        KeecoBackNavigation.INSTANCE.attach(this);
        observeImeInsets();
    }

    /**
     * The Bridge construction gate (called by BridgeActivity at the end of
     * its onCreate). On an unsupported system WebView this stops HERE:
     * super.load() — which builds the Bridge, its WebView and every plugin
     * transport — is never reached.
     */
    @Override
    protected void load() {
        if (!webViewCapable) {
            showWebViewCompatibilityNotice();
            return;
        }
        super.load();
    }

    private boolean hasRequiredWebViewFeatures() {
        try {
            return WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT);
        } catch (RuntimeException | LinkageError providerMissingOrBroken) {
            // A missing or broken WebView provider surfaces as a runtime or
            // linkage failure inside even the feature check; that state IS
            // "unsupported" — fail closed into the notice, never into a
            // crash. Fatal VM errors keep propagating.
            return false;
        }
    }

    private void showWebViewCompatibilityNotice() {
        if (compatibilityNoticeShown) return;
        compatibilityNoticeShown = true;
        setContentView(R.layout.activity_webview_compatibility);
        // The fallback view has no Capacitor plugins to inset it: pad for
        // status/navigation bars and display cutouts directly (READ only —
        // the insets are returned unchanged).
        android.view.View noticeRoot = findViewById(R.id.webview_compatibility_root);
        ViewCompat.setOnApplyWindowInsetsListener(noticeRoot, (view, insets) -> {
            androidx.core.graphics.Insets bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return insets;
        });
        Button openSettings = findViewById(R.id.webview_compatibility_settings);
        openSettings.setOnClickListener((view) -> openSafeSystemSettings());
    }

    /**
     * Only system-owned screens, resolved defensively: no store, no
     * sideload, no vendor assumption. If nothing resolves, the notice text
     * already tells the user where to go.
     */
    private void openSafeSystemSettings() {
        try {
            // The device-info pane is where vendor system-update entries
            // live on most ROMs (the dedicated update action is not in the
            // public SDK).
            startActivity(new Intent(Settings.ACTION_DEVICE_INFO_SETTINGS));
            return;
        } catch (ActivityNotFoundException | SecurityException notResolvable) {
            // Not every ROM resolves — or permits — it; fall through.
        }
        try {
            startActivity(new Intent(Settings.ACTION_SETTINGS));
        } catch (ActivityNotFoundException | SecurityException unresolved) {
            // Leave the user on the notice; the guidance text stands alone.
        }
    }

    /**
     * The host's own keyboard truth (bridge v1.4 `ime.visibility`):
     * `insets.isVisible(ime())` is derived from the window's actual insets,
     * so it stays correct across ROTATION (the keyboard stays open and the
     * viewport dimensions change — where every height heuristic breaks) and
     * across FOCUS TRANSFER between fields (no focus event accompanies it).
     *
     * The listener sits on the WEBVIEW, not the decor view, and returns the
     * insets UNCHANGED: Capacitor's SystemBars plugin owns its own decor-view
     * listener (safe-area/insets delivery to the page), and this observer
     * only READS — it never mutates insets, padding or dispatch.
     */
    private void observeImeInsets() {
        if (imeInsetsObserved) return;
        android.webkit.WebView webView = getKeeCoWebView();
        if (webView == null) {
            // The WebView can briefly be absent here (recreation timing);
            // onResume retries — keyboard evidence must not be silently lost.
            return;
        }
        ViewCompat.setOnApplyWindowInsetsListener(webView, this.imeInsetsListener);
        imeInsetsObserved = true;
    }

    private final androidx.core.view.OnApplyWindowInsetsListener imeInsetsListener = (view, insets) -> {
        boolean imeOpen = insets.isVisible(WindowInsetsCompat.Type.ime());
        KeecoBridgePlugin.Companion.reportImeVisibility(imeOpen);
        return insets;
    };

    /**
     * Test access to the hardened boundary's WebView. The inherited bridge
     * field is protected (fine for this Java class, invisible to a Kotlin
     * test), so the instrumented evidence tests read it through here.
     */
    public android.webkit.WebView getKeeCoWebView() {
        return bridge == null ? null : bridge.getWebView();
    }

    @Override
    public void onPause() {
        super.onPause();
        // A pending hardware-back consultation is unknowable once THIS host
        // pauses (the page may freeze before replying): cancel as UNKNOWN.
        // Instance-scoped — a paused OLD host behind a recreation changes
        // nothing for the new one.
        KeecoBackNavigation.INSTANCE.onHostPaused(this);
    }

    @Override
    public void onStop() {
        super.onStop();
        TrustedHostHolder.requestPause();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (shareReceiverReady) KeecoDeviceFacilities.share(this, intent);
        ac.cn.tlaic.keeco.trusted.TodoReminders.captureOpen(this, intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        observeImeInsets();
        if (webViewCapable && bridge != null) TrustedHostHolder.requestResume(this);
        KeecoDeviceFacilities.resumeShares();
        KeecoDeviceFacilities.resumeAssistant();
        KeecoLauncher.resume(this);
    }

    @Override
    public void onDestroy() {
        KeecoDeviceFacilities.detach(this);
        codeScanner.close();
        if (isFinishing()) {
            TrustedHostHolder.requestFinish(this);
        }
        // The channel's per-instance state is fenced FIRST (instance-keyed:
        // a recreation's fresh load already fenced this instance's state, so
        // this late detach is a no-op there), then the back state.
        KeecoBridgePlugin.Companion.onWebViewDetached(getKeeCoWebView());
        KeecoBackNavigation.INSTANCE.onHostDestroyed(this);
        imeInsetsObserved = false;
        super.onDestroy();
    }
}
