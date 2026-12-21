package ac.cn.tlaic.keeco

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.util.Locale
import org.xmlpull.v1.XmlPullParser

internal data class KeecoPackageInstallerArchive(
    val file: File, val name: String, val version: Long, val signer: String, val previous: Long?
) {
    fun review() = KeecoRecordChange.Review(name, listOf(
        KeecoRecordChange.Field("版本号", previous?.let { "$it → $version" } ?: version.toString()),
        KeecoRecordChange.Field("大小", "${file.length()} 字节"),
        KeecoRecordChange.Field("签名证书 SHA-256", signer)
    ))

    companion object {
        const val LIMIT = 128L * 1024 * 1024
        private val packageId = Regex("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+")
        private fun invalid(): Nothing = throw KeecoDeviceData.Refused("installer_invalid_apk")
        private fun tooLarge(): Nothing = throw KeecoDeviceData.Refused("installer_too_large")

        fun copy(source: InputStream, destination: OutputStream, signal: CancellationSignal) {
            val buffer = ByteArray(65536)
            var count = 0L
            while (true) {
                signal.throwIfCanceled()
                val size = source.read(buffer)
                if (size == -1) break
                if (size <= 0) invalid()
                count += size
                if (count > LIMIT) tooLarge()
                destination.write(buffer, 0, size)
            }
            if (count == 0L) invalid()
        }

        fun read(context: Context, uri: Uri, file: File, signal: CancellationSignal): KeecoPackageInstallerArchive {
            if (uri.scheme != "content" || uri.authority.isNullOrBlank()) invalid()
            context.contentResolver.openAssetFileDescriptor(uri, "r", signal)?.use {
                if (it.length > LIMIT) tooLarge()
                it.createInputStream().use { input -> file.outputStream().use { out -> copy(input, out, signal) } }
            } ?: invalid()
            signal.throwIfCanceled()
            return inspect(context, file)
        }

        @Suppress("DEPRECATION")
        fun inspect(context: Context, file: File): KeecoPackageInstallerArchive {
            val pm = context.packageManager
            val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
            fun PackageInfo.versionCodeLong() = if (Build.VERSION.SDK_INT >= 28) longVersionCode else versionCode.toLong()
            fun PackageInfo.singleSigner() = (if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners
                else signatures)?.singleOrNull() ?: invalid()
            val candidate = pm.getPackageArchiveInfo(file.path, flags) ?: invalid()
            val name = candidate.packageName
            if (name in setOf(context.packageName, "ac.cn.tlaic.keeco", "ac.cn.tlaic.keeco.acceptance",
                    "ac.cn.tlaic.keeco.acceptance.shizuku"))
                throw KeecoDeviceData.Refused("installer_self")
            val version = candidate.versionCodeLong()
            if (name.length > 255 || !packageId.matches(name) || version <= 0 || !candidate.splitNames.isNullOrEmpty()) invalid()
            val app = candidate.applicationInfo ?: invalid()
            app.sourceDir = file.path
            app.publicSourceDir = file.path
            // A WebView process may resolve the unqualified manifest to WebView itself.
            // Select the archive explicitly by package and build before inspecting split flags.
            val assets = pm.getResourcesForApplication(app).assets
            var matched = false
            for (cookie in 1..128) {
                val parser = try { assets.openXmlResourceParser(cookie, "AndroidManifest.xml") }
                    catch (_: java.io.IOException) { continue }
                parser.use { xml ->
                    while (xml.next() != XmlPullParser.END_DOCUMENT) {
                        if (xml.eventType != XmlPullParser.START_TAG) continue
                        if (xml.name == "manifest") {
                            if (xml.getAttributeValue(null, "package") != name ||
                                xml.getAttributeIntValue("http://schemas.android.com/apk/res/android", "versionCode", -1) != candidate.versionCode) break
                            matched = true
                        }
                        if (!matched || xml.name == "uses-split") invalid()
                        if (xml.name != "manifest" && xml.name != "application") continue
                        for (index in 0 until xml.attributeCount) {
                            when (xml.getAttributeName(index)) {
                                "split", "requiredSplitTypes", "configForSplit" -> if (!xml.getAttributeValue(index).isNullOrEmpty()) invalid()
                                "isSplitRequired", "isFeatureSplit" -> if (xml.getAttributeBooleanValue(index, true)) invalid()
                            }
                        }
                    }
                }
                if (matched) break
            }
            if (!matched) invalid()
            val signer = candidate.singleSigner()
            // Android may hide an existing installation. The OS makes the final update decision.
            val current = try { pm.getPackageInfo(name, flags) } catch (_: PackageManager.NameNotFoundException) { null }
            if (current != null) {
                if (current.singleSigner() != signer) throw KeecoDeviceData.Refused("installer_signature_conflict")
                if (current.versionCodeLong() >= version) throw KeecoDeviceData.Refused("installer_downgrade")
            }
            val digest = MessageDigest.getInstance("SHA-256").digest(signer.toByteArray())
            val fingerprint = digest.joinToString("") { "%02X".format(Locale.ROOT, it) }
            return KeecoPackageInstallerArchive(file, name, version, fingerprint, current?.versionCodeLong())
        }
    }
}
