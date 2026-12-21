package ac.cn.tlaic.keeco

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.os.Build
import androidx.annotation.RequiresApi
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal object KeecoWifiConnection {
    const val REDACTED = "<unknown ssid>"
    class Snapshot(val connected: Boolean, val validated: Boolean, val name: String? = null)

    fun mayReadName(context: Context): Boolean {
        if (context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) return false
        if (Build.VERSION.SDK_INT < 28) return true
        return context.getSystemService(LocationManager::class.java)?.isLocationEnabled == true
    }

    fun read(context: Context, withName: Boolean): Snapshot {
        val connectivity = context.getSystemService(ConnectivityManager::class.java) ?: return Snapshot(false, false)
        val network = connectivity.activeNetwork ?: return Snapshot(false, false)
        val caps = connectivity.getNetworkCapabilities(network)
        if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) != true) return Snapshot(false, false)
        if (!withName) return state(caps)
        val name = if (mayReadName(context) && !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
            @Suppress("DEPRECATION")
            val info = if (Build.VERSION.SDK_INT >= 31) current(connectivity, network)
                else context.applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo
            decoded(info?.ssid)
        } else null
        val after = connectivity.activeNetwork ?: return Snapshot(false, false)
        val latest = connectivity.getNetworkCapabilities(after)
        if (latest?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) != true) return Snapshot(false, false)
        return state(latest, name?.takeIf {
            network == after && !latest.hasTransport(NetworkCapabilities.TRANSPORT_VPN) && mayReadName(context)
        })
    }

    private fun state(caps: NetworkCapabilities, name: String? = null) = Snapshot(
        true, caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET), name)

    // Non-UTF-8 SSIDs are returned as hex. Never compare those digits with a textual name.
    internal fun decoded(value: String?): String? = value?.takeIf {
        it.length > 2 && it.first() == '"' && it.last() == '"'
    }?.substring(1, value.lastIndex)?.takeIf { it != REDACTED }

    @RequiresApi(31)
    private fun current(connectivity: ConnectivityManager, expected: Network): WifiInfo? {
        val result = AtomicReference<WifiInfo?>()
        val finished = CountDownLatch(1)
        val callback = object : ConnectivityManager.NetworkCallback(FLAG_INCLUDE_LOCATION_INFO) {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (network == expected && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                    !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) result.set(caps.transportInfo as? WifiInfo)
                finished.countDown()
            }
            override fun onLost(network: Network) {
                if (network == expected) finished.countDown()
            }
        }
        // An arbitrary Wi-Fi callback may describe a secondary or local-only connection.
        connectivity.registerDefaultNetworkCallback(callback)
        try {
            return if (finished.await(3, TimeUnit.SECONDS) && connectivity.activeNetwork == expected) result.get() else null
        } finally { connectivity.unregisterNetworkCallback(callback) }
    }
}
