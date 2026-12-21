package ac.cn.tlaic.keeco

import android.app.KeyguardManager
import android.content.Context
import android.content.pm.PackageManager
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.NfcAdapter
import android.nfc.tech.Ndef
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.widget.Button
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

internal object KeecoNfcTag {
    val actions = setOf("nfcTag.status", "nfcTag.write")
    fun supported(context: Context) = context.packageManager.hasSystemFeature(PackageManager.FEATURE_NFC) &&
        NfcAdapter.getDefaultAdapter(context) != null

    fun valid(kind: String, value: String): Boolean {
        if (value.isBlank() || value.length > 2000 || !Charsets.UTF_8.newEncoder().canEncode(value) ||
            value.toByteArray().size > 2000 ||
            value.any { it.isISOControl() && it != '\n' || it.category == CharCategory.FORMAT ||
                it == '\u2028' || it == '\u2029' }) return false
        return when (kind) {
            "text" -> !value.trimStart().startsWith("https://", true) && !value.trimStart().startsWith("http://", true)
            "url" -> KeecoDownloadSource.parse(value) != null
            else -> false
        }
    }

    fun encode(kind: String, value: String): ByteArray {
        require(valid(kind, value))
        val record = if (kind == "text") NdefRecord.createTextRecord("zh", value) else NdefRecord.createUri(value)
        return NdefMessage(record).toByteArray()
    }

    interface Reader {
        val enabled: Boolean
        fun listen(found: (KeecoNdefWrite.Target?) -> Unit)
        fun stop()
    }

    private class Device(private val ndef: Ndef) : KeecoNdefWrite.Target {
        override val id get() = ndef.tag.id
        override val writable get() = ndef.isWritable
        override val capacity get() = ndef.maxSize
        override val connected get() = ndef.isConnected
        override fun connect() = ndef.connect()
        override fun read() = ndef.ndefMessage?.toByteArray()
        override fun write(message: ByteArray) = ndef.writeNdefMessage(NdefMessage(message))
        override fun close() = ndef.close()
    }

    fun perform(task: KeecoSystemTask) {
        require(task.input.length() == 0)
        if (!supported(task.host)) return task.fail("nfc_unavailable")
        val adapter = NfcAdapter.getDefaultAdapter(task.host) ?: return task.fail("nfc_unavailable")
        KeecoNativeSessions.guarded(task) {
            if (task.action == "nfcTag.status") task.data(JSONObject().put("enabled", adapter.isEnabled))
            else start(task, object : Reader {
                override val enabled get() = adapter.isEnabled
                override fun listen(found: (KeecoNdefWrite.Target?) -> Unit) {
                    adapter.enableReaderMode(task.host, { tag ->
                        found(runCatching { Ndef.get(tag)?.let(::Device) }.getOrNull())
                    }, NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
                        NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V, Bundle())
                }
                override fun stop() = adapter.disableReaderMode(task.host)
            })
        }
    }

    fun start(task: KeecoSystemTask, reader: Reader) = KeecoNativeSessions.guarded(task) {
        require(task.action == "nfcTag.write" && task.input.length() == 0)
        if (!reader.enabled) return@guarded task.fail("nfc_off")
        val flow = Flow(task, reader)
        task.host.lifecycle.addObserver(flow)
        task.dispose { task.host.lifecycle.removeObserver(flow) }
        KeecoNfcForm(task).show { kind, value ->
            KeecoNativeSessions.guarded(task) { flow.listen(kind, value) }
        }
    }

    private class Flow(val task: KeecoSystemTask, val reader: Reader) : DefaultLifecycleObserver {
        private val host = task.host
        private var current: KeecoActionSheet? = null
        private var target: KeecoNdefWrite.Target? = null
        private var transfer: KeecoNdefWrite? = null
        private val seen = AtomicBoolean()
        private val locked = host.getSystemService(KeyguardManager::class.java)
        @Volatile private var paused = false

        override fun onPause(owner: LifecycleOwner) {
            paused = true
            cancel()
        }

        private fun cancel() {
            if (transfer?.stop() == "nfc_unverified") task.fail("nfc_unverified") else task.finish("cancelled")
        }

        private fun panel(title: String, detail: String, button: String? = null, approve: () -> Unit = {}) {
            current?.dismiss()
            val sheet = KeecoActionSheet(host, task.action, button)
            current = sheet
            sheet.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            sheet.present(title, detail, null, false, ::cancel) {
                task.guard { KeecoNativeSessions.guarded(task, approve) }
            }
            if (button == null) sheet.findViewById<Button>(android.R.id.button1)?.visibility = View.GONE
        }

        fun listen(kind: String, value: String) {
            if (!reader.enabled) return task.fail("nfc_off")
            val write = KeecoNdefWrite(encode(kind, value)) {
                !paused && KeecoNativeSessions.valid(task) && !locked.isDeviceLocked
            }
            transfer = write
            task.dispose {
                write.stop()
                current?.dismiss()
                current = null
                target?.let { channel -> Thread { runCatching { channel.close() } }.start() }
                reader.stop()
            }
            panel("请贴近 NFC 标签", "请将手机背面贴近一个可写的 NDEF 标签，保持不动。检测不会写入。")
            reader.listen { tag ->
                if (!seen.compareAndSet(false, true)) task.fail(write.stop())
                else task.later(0) {
                    KeecoNativeSessions.guarded(task) {
                        if (tag == null) return@guarded task.fail("nfc_not_writable")
                        target = tag
                        Thread {
                            try {
                                val capacity = write.inspect(tag)
                                task.later(0) {
                                    KeecoNativeSessions.guarded(task) { review(write, capacity, kind, value) }
                                }
                            } catch (e: KeecoDeviceData.Refused) { task.fail(e.code) }
                            catch (_: Exception) { task.fail("nfc_changed") }
                        }.start()
                    }
                }
            }
            task.later(45000) {
                if (write.stop() == "nfc_unverified") task.fail("nfc_unverified") else task.fail("nfc_timeout")
            }
        }

        private fun review(write: KeecoNdefWrite, capacity: Int, kind: String, value: String) {
            val label = if (kind == "text") "普通文字" else "HTTPS 链接"
            val existing = if (write.replaced) "有，将全部覆盖" else "无"
            val warning = if (write.replaced) "覆盖后无法恢复原内容。" else "写入后，其他人可以读取。"
            panel("核对写入内容", "$label\n$value\n\n写入大小  ${write.size} 字节\n标签容量  $capacity 字节\n" +
                "原有内容  $existing\n\n请保持标签不动。$warning", if (write.replaced) "确认覆盖" else "确认写入") {
                if (!reader.enabled) return@panel task.fail("nfc_off")
                panel("正在写入并核对", "请不要移开手机或标签。写入后将回读核对。")
                current?.setCancelable(false)
                current?.findViewById<Button>(android.R.id.button2)?.visibility = View.GONE
                Thread {
                    try {
                        // The host first invalidates the job, then samples this flag on release.
                        // The last live check after publishing it prevents a cancelled job from writing.
                        write.confirm { task.nfcWriteAttempted = true }
                        task.later(0) {
                            if (!KeecoNativeSessions.valid(task) || paused || write.interrupted) task.fail("nfc_unverified")
                            else task.data(JSONObject().put("kind", kind).put("bytes", write.size)
                                .put("replaced", write.replaced).put("verified", true))
                        }
                    } catch (e: KeecoDeviceData.Refused) { task.fail(e.code) }
                    catch (_: Exception) { task.fail(if (task.nfcWriteAttempted) "nfc_unverified" else "nfc_changed") }
                }.start()
            }
        }
    }
}
