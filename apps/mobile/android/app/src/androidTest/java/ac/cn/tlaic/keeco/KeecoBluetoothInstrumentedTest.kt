package ac.cn.tlaic.keeco

import android.Manifest
import android.os.Build
import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.util.UUID

class KeecoBluetoothInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val native by lazy { KeecoDeviceFacilities(app) }
    private val owner = UUID.randomUUID().toString()
    private fun call(op: String, data: JSONObject = JSONObject()) = JSONObject(native.call(op, data.toString()))
    private fun bind(account: String = owner) = call("ble.session", JSONObject()
        .put("accountScope", account).put("expiresAt", System.currentTimeMillis() + 120000))
    private fun request(action: String) = JSONObject().put("action", action).put("input", JSONObject()).apply {
        if (action.startsWith("ble.")) put("accountScope", owner).put("personal", true)
        else put("approved", true)
    }
    private fun runAction(action: String, verify: (JSONObject, JSONObject) -> Unit) {
        val id = JSONObject().put("id", call("start", request(action)).getInt("value"))
        try {
            val until = SystemClock.elapsedRealtime() + 75000
            while (SystemClock.elapsedRealtime() < until) {
                val response = call("poll", id).getJSONObject("value")
                if (response.getString("status") != "pending") return verify(id, response)
                SystemClock.sleep(80)
            }
            fail("Timed out")
        } finally { call("release", id) }
    }
    @Before fun isolated() {
        assumeTrue(app.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64" &&
            Build.VERSION.SDK_INT >= 31 && args.getString("isolatedDevice") == "1")
    }

    @Test fun permissionsAndPersonalSession() {
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                assertTrue(call("describe").getJSONObject("value").getBoolean("bleSession"))
                assertArrayEquals(arrayOf(Manifest.permission.BLUETOOTH_SCAN), KeecoDeviceAccess.runtime("bluetooth-scan"))
                assertArrayEquals(arrayOf(Manifest.permission.BLUETOOTH_CONNECT), KeecoDeviceAccess.runtime("bluetooth"))
                assertTrue(call("start", request("ble.battery").put("personal", false)).has("error"))
                assertTrue(call("start", request("ble.battery").put("approved", true)).has("error"))
                bind()
                runAction("ble.status") { id, reply ->
                    assertEquals("completed", reply.getString("status"))
                    val data = reply.getJSONObject("data")
                    assertEquals(setOf("enabled", "scanGranted", "connectGranted"), data.keys().asSequence().toSet())
                    assertEquals(KeecoDeviceAccess.state(app, "bluetooth-scan") == "granted", data.getBoolean("scanGranted"))
                    assertEquals(KeecoDeviceAccess.state(app, "bluetooth") == "granted", data.getBoolean("connectGranted"))
                    bind(UUID.randomUUID().toString())
                    bind()
                    assertEquals("ble_session_expired", call("poll", id).getJSONObject("value").getString("code"))
                }
            } finally { call("close") }
        }
    }

    @Test fun manuallyChooseEmulatedPeripheral() {
        // This opt-in test requires an isolated emulator with a virtual peripheral and manual consent.
        val action = args.getString("syntheticBle")
        assumeTrue(action == "bluetooth.pick" || action == "ble.battery")
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                SystemClock.sleep(1500)
                bind()
                runAction(checkNotNull(action)) { _, reply ->
                    val expected = args.getString("expected") ?: "completed"
                    if (expected == "cancelled") assertEquals(expected, reply.getString("status"))
                    else if (expected != "completed") {
                        assertEquals("failed", reply.getString("status"))
                        assertEquals(expected, reply.getString("code"))
                    } else {
                        assertEquals(reply.optString("code"), "completed", reply.getString("status"))
                        val data = reply.getJSONObject("data")
                        assertEquals("KeeCo Battery", data.getString("name"))
                        assertEquals(2, data.length())
                        if (action == "bluetooth.pick") assertTrue(data.getInt("rssi") in -127 until 127)
                        else if (args.getString("tripleBattery") == "1") {
                            assertFalse(data.has("level"))
                            val levels = data.getJSONArray("levels").toString()
                            assertEquals("[51,82,0]", levels)
                            InstrumentationRegistry.getInstrumentation().sendStatus(0, android.os.Bundle().apply {
                                putString("stream", "\nMultiple battery services read in order: $levels\n")
                            })
                        }
                        else assertEquals(73, data.getInt("level"))
                    }
                }
            } finally { call("close") }
        }
    }
}
