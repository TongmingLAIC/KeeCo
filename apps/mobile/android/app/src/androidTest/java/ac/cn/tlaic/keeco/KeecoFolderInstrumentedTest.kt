package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.DocumentsContract
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Run only with /sdcard/Documents/KeeCoAccountFixture/sub/fixture.txt on a disposable emulator. */
class KeecoFolderInstrumentedTest {
    private val runtime = InstrumentationRegistry.getInstrumentation()
    private val app = runtime.targetContext
    private val ui get() = runtime.uiAutomation
    private val native = KeecoDeviceFacilities(app)
    private val first = "synthetic-first"
    private val second = "synthetic-second"
    private var owner = first
    private val fixture = "KeeCoAccountFixture"
    private val legacy get() = app.getSharedPreferences("keeco-device-folders", Context.MODE_PRIVATE)
    private val owned get() = app.getSharedPreferences("keeco-owned-folders", Context.MODE_PRIVATE)
    private val held get() = app.contentResolver.persistedUriPermissions.filter { DocumentsContract.isTreeUri(it.uri) && DocumentsContract.getTreeDocumentId(it.uri) == "primary:Documents/$fixture" }

    private fun call(method: String, input: JSONObject = JSONObject()) = JSONObject(native.call(method, input.toString()))
    private fun bind(account: String, ttl: Long = 180000L) {
        owner = account
        val value = JSONObject().put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + ttl)
        assertFalse(call("folders.session", value).has("error"))
    }

    private fun waitFor(label: String, action: () -> Boolean) {
        val until = SystemClock.elapsedRealtime() + 36000L
        while (!action()) {
            if (SystemClock.elapsedRealtime() > until) fail(label)
            SystemClock.sleep(100)
        }
    }

    private fun start(action: String, ref: String? = null, account: String = owner): JSONObject {
        val input = JSONObject().put("ref", ref)
        if (action == "folders.read" || action == "folder.list") input.put("limit", 10)
        if (action == "folder.fetch") input.put("path", "sub/fixture.txt")
        val started = call("start", JSONObject().put("action", action).put("input", input).put("accountScope", account))
        return JSONObject().put("id", started.getInt("value"))
    }

    private fun value(id: JSONObject, release: Boolean = true): JSONObject {
        var result = JSONObject()
        waitFor("folder task pending") {
            result = call("poll", id).getJSONObject("value")
            result.getString("status") != "pending"
        }
        if (release) {
            call("release", id)
            runtime.waitForIdleSync()
        }
        return result
    }

    private fun success(id: JSONObject, release: Boolean = true): JSONObject {
        val result = value(id, release)
        assertEquals(result.toString(), "completed", result.getString("status"))
        return result
    }
    private fun unavailable(id: JSONObject) = assertEquals("folder_unavailable", value(id).getString("code"))
    private fun expired(id: JSONObject) = assertEquals("folder_session_expired", value(id).getString("code"))
    private fun list() = success(start("folders.read")).getJSONArray("records")
    private fun choose(text: String, button: Boolean = false): Boolean {
        val node = ui.rootInActiveWindow?.findAccessibilityNodeInfosByText(text)?.firstOrNull {
            it.text?.toString().equals(text, true) && (!button || it.isClickable)
        } ?: return false
        return generateSequence(node) { it.parent }.take(5).firstOrNull { it.isClickable && it.isEnabled }
            ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
    }

    private fun openPicker(): JSONObject {
        val id = start("folder.grant")
        waitFor("system folder picker") {
            ui.rootInActiveWindow?.packageName?.toString()?.endsWith("documentsui") == true
        }
        return id
    }

    private fun chooseFixture() {
        var attempts = 0
        waitFor("picker fixture") {
            if (choose("Allow")) return@waitFor true
            val root = ui.rootInActiveWindow
            val inside = root?.findAccessibilityNodeInfosByText("Files in $fixture")?.isNotEmpty() == true ||
                root?.findAccessibilityNodeInfosByText("Use this folder")?.any { it.isEnabled } == true &&
                root.findAccessibilityNodeInfosByText(fixture).any { it.text?.toString() == fixture && !it.isClickable } &&
                root.findAccessibilityNodeInfosByText("sub").isNotEmpty()
            if (inside) choose("Use this folder")
            else if (!choose(fixture) && !choose("Documents") && !choose("Android SDK built for arm64") && attempts++ % 4 == 0)
                root?.findAccessibilityNodeInfosByText("Show roots")?.firstOrNull()?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            SystemClock.sleep(380)
            false
        }
        waitFor("back to KeeCo") { ui.rootInActiveWindow?.packageName == app.packageName }
    }

    private fun grant(): String {
        val request = openPicker()
        chooseFixture()
        val data = success(request).getJSONObject("data")
        assertEquals(fixture, data.getString("name"))
        assertEquals(1, held.size)
        assertFalse(held.single().isWritePermission)
        return data.getString("ref")
    }

    private fun fetch(ref: String): JSONObject {
        val id = start("folder.fetch", ref)
        waitFor("approve read") { choose("取用文件", true) }
        assertEquals("fixture.txt", success(id, false).getString("name"))
        val bytes = call("read", id.put("offset", 0)).getString("value")
        assertEquals("Folder scope check\n", Base64.decode(bytes, Base64.DEFAULT).decodeToString())
        return id
    }

    @Test fun pickerAuthorityIsPerAccountAndPerLogin() {
        val options = InstrumentationRegistry.getArguments()
        assumeTrue(options.getString("isolatedDevice") == "1" && options.getString("isolatedFolders") == "1")
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance" &&
            Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34)
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                assertTrue(call("describe").getJSONObject("value").getBoolean("foldersSession"))
                assertTrue(call("start", JSONObject().put("action", "folders.read").put("input", JSONObject())).has("error"))
                expired(start("folders.read"))
                bind(first)
                expired(start("folders.read", account = second))
                assertEquals(0, list().length())
                val late = openPicker()
                call("folders.session")
                bind(first)
                chooseFixture()
                expired(late)
                assertTrue(held.isEmpty())

                // Seed a persisted URI in the historical unowned format, then require a fresh picker.
                val old = grant()
                val uri = held.single().uri.toString()
                assertTrue(legacy.edit().putString(old, uri).commit())
                val oldKey = KeecoJobLedger.digest(first.toByteArray()) + ":" + old
                assertTrue(owned.edit().remove(oldKey).commit())
                assertEquals(0, list().length())
                unavailable(start("folder.list", old))
                val a = grant()
                assertNotEquals(old, a)
                assertEquals(a, list().getJSONObject(0).getString("ref"))
                val firstRead = fetch(a)
                val confirmed = start("folder.list", a)
                waitFor("review folder") { ui.rootInActiveWindow?.findAccessibilityNodeInfosByText("列出文件夹内容")?.isNotEmpty() == true }
                bind(second)
                expired(confirmed)
                assertEquals("folder_session_expired", call("read", firstRead).getString("error"))
                expired(firstRead)
                assertEquals(0, list().length())
                unavailable(start("folder.fetch", a))
                unavailable(start("folder.revoke", a))
                val b = grant()
                assertNotEquals(a, b)
                assertEquals(2, owned.all.size)
                assertFalse(owned.all.toString().let { it.contains(first) || it.contains(second) || it.contains(fixture) })

                val before = start("folders.read")
                assertEquals(1, success(before, false).getJSONArray("records").length())
                val file = fetch(b)
                call("folders.session")
                bind(second)
                expired(before)
                assertEquals("folder_session_expired", call("read", file).getString("error"))
                expired(file)
                assertEquals(b, list().getJSONObject(0).getString("ref"))

                bind(first)
                val oldBytes = fetch(a)
                success(start("folder.revoke", a))
                assertEquals("folder_unavailable", call("read", oldBytes).getString("error"))
                unavailable(oldBytes)
                unavailable(start("folder.list", a))
                assertEquals(1, held.size)
                val again = grant()
                assertNotEquals(a, again)
                unavailable(start("folder.list", a))
                val page = start("folder.list", again)
                waitFor("approve list") { choose("列出文件夹内容", true) }
                assertEquals("sub", success(page).getJSONArray("records").getJSONObject(0).getString("name"))
                success(start("folder.revoke", again))

                bind(second)
                val expiring = fetch(b)
                bind(second, 150L)
                SystemClock.sleep(260)
                assertEquals("folder_session_expired", call("read", expiring).getString("error"))
                bind(second)
                expired(expiring)
                val finalRead = fetch(b)
                success(finalRead)
                success(start("folder.revoke", b))
                assertTrue(held.isEmpty())
                assertEquals(0, list().length())
                // Simulate the OS withdrawing a SAF permission between poll and read.
                val withdrawn = grant()
                val cache = fetch(withdrawn)
                app.contentResolver.releasePersistableUriPermission(held.single().uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                assertTrue(held.isEmpty())
                assertEquals("folder_unavailable", call("read", cache).getString("error"))
                unavailable(cache)
                assertEquals(0, list().length())
                val replacement = grant()
                assertNotEquals(withdrawn, replacement)
                unavailable(start("folder.list", withdrawn))
                success(start("folder.revoke", replacement))
                assertTrue(held.isEmpty())
                assertTrue(legacy.contains(old))
                assertTrue(legacy.edit().remove(old).commit())
            } finally {
                call("close")
            }
        }
    }
}
