package ac.cn.tlaic.keeco

import android.os.Build
import android.os.CancellationSignal
import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.UUID

class KeecoPackageInstallerInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val owner = "installer-fixture-" + UUID.randomUUID()
    private val ref = "01900000-0000-7000-8000-" + UUID.randomUUID().toString().takeLast(12)
    private lateinit var scenario: ActivityScenario<MainActivity>
    private lateinit var native: KeecoDeviceFacilities

    @Before fun setup() {
        assumeTrue(args.getString("isolatedDevice") == "1" && args.getString("isolatedInstaller") == "1")
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64" && Build.VERSION.SDK_INT >= 34)
        scenario = ActivityScenario.launch(MainActivity::class.java)
        native = KeecoDeviceFacilities(app)
        assertTrue(call("describe").getJSONObject("value").getBoolean("installerSession"))
        bind(owner)
    }

    @After fun cleanup() {
        if (::native.isInitialized) native.call("close", "{}")
        if (::scenario.isInitialized) scenario.close()
    }

    private fun call(op: String, value: JSONObject = JSONObject()) = JSONObject(native.call(op, value.toString()))
    private fun bind(account: String, until: Long = System.currentTimeMillis() + 180000) {
        val input = JSONObject().put("accountScope", account).put("expiresAt", until)
        assertFalse(call("installer.session", input).has("error"))
    }

    private fun perform(action: String, input: JSONObject = JSONObject(), account: String = owner): JSONObject {
        val request = JSONObject().put("accountScope", account).put("action", "installer.$action").put("input", input)
        if (action == "install") request.put("jobRef", ref)
        val id = JSONObject().put("id", call("start", request).getInt("value"))
        try {
            val deadline = SystemClock.elapsedRealtime() + 150000
            while (SystemClock.elapsedRealtime() < deadline) {
                val result = call("poll", id).getJSONObject("value")
                if (result.optString("status") != "pending") return result
                SystemClock.sleep(100)
            }
            error("No terminal result")
        } finally { call("release", id) }
    }

    @Test fun statusAndOwnerBoundary() {
        val reported = perform("status").getJSONObject("data").getBoolean("allowed")
        assertEquals(app.packageManager.canRequestPackageInstalls(), reported)
        if (!reported) assertEquals("installer_permission_required", perform("install").getString("code"))
        assertEquals("installer_session_expired", perform("status", account = "other").getString("code"))
        assertEquals("installer_unavailable", perform("jobs", JSONObject().put("ref", "unknown")).getString("code"))
        bind(owner, 1)
        assertEquals("installer_session_expired", perform("jobs").getString("code"))
    }

    @Test fun invalidContentAndHistory() {
        val ledger = KeecoPackageInstallerLedger(app)
        val key = KeecoJobLedger.digest(owner.toByteArray())
        val selected = File.createTempFile("dummy-", ".apk", app.cacheDir)
        try {
            val empty = runCatching {
                selected.outputStream().use {
                    KeecoPackageInstallerArchive.copy(byteArrayOf().inputStream(), it, CancellationSignal())
                }
            }.exceptionOrNull()
            assertEquals("installer_invalid_apk", (empty as KeecoDeviceData.Refused).code)
            val archive = KeecoPackageInstallerArchive(selected, "org.example.keecotest.installable", 1L, "fixture", null)
            ledger.begin(ref, key, 29, archive)
            ledger.settle(ref, 30, "completed")
            assertEquals("unavailable", ledger.list(key, ref, null).getJSONArray("jobs").getJSONObject(0).getString("state"))
            ledger.settle(ref, 29, "cancelled")
            ledger.settle(ref, 29, "completed")
            val row = perform("jobs").getJSONObject("data").getJSONArray("jobs").getJSONObject(0)
            assertEquals("cancelled", row.getString("state"))
            assertFalse(row.has("_session") || row.has("_owner"))
            assertEquals(0, ledger.list("another", ref, null).getJSONArray("jobs").length())
        } finally {
            selected.delete()
            app.getSharedPreferences("keeco-installer-jobs", 0).edit().remove(ref).commit()
        }
    }

    @Test fun signedSingleAndSplitArchives() {
        val single = File(app.cacheDir, "fixture-single.apk")
        val split = File(app.cacheDir, "fixture-split.apk")
        assumeTrue(single.isFile && split.isFile)
        val apk = KeecoPackageInstallerArchive.inspect(app, single)
        assertEquals("org.example.keecotest.installable", apk.name)
        assertEquals(3L, apk.version)
        val rejected = runCatching { KeecoPackageInstallerArchive.inspect(app, split) }.exceptionOrNull()
        assertTrue(rejected is KeecoDeviceData.Refused)
        assertEquals("installer_invalid_apk", (rejected as KeecoDeviceData.Refused).code)
    }

    // Manual acceptance uses inert, separately signed fixture APKs. The test never taps an
    // installer button or supplies the file path to the plugin.
    @Test fun manualPicker() {
        val expected = args.getString("installerExpected")
        assumeTrue(expected != null && Build.VERSION.SDK_INT >= 34)
        val result = perform("install")
        val status = result.optString("code", result.getString("status"))
        assertEquals(result.toString(), expected, status)
        if (status == "completed") {
            val receipt = result.getJSONObject("data")
            assertEquals(ref, receipt.getString("ref"))
            assertEquals("completed", receipt.getString("state"))
            SystemClock.sleep(800)
            val jobs = perform("jobs", JSONObject().put("ref", ref)).getJSONObject("data")
            assertFalse(jobs.getBoolean("truncated"))
            val job = jobs.getJSONArray("jobs").getJSONObject(0)
            assertEquals("org.example.keecotest.installable", job.getString("packageName"))
            assertEquals(args.getString("expectedVersion"), job.getString("versionCode"))
            assertEquals("completed", job.getString("state"))
            bind("another")
            assertEquals(0, perform("jobs", account = "another").getJSONObject("data").getJSONArray("jobs").length())
        }
    }
}
