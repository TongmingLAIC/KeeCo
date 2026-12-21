package ac.cn.tlaic.keeco

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.graphics.pdf.PdfRenderer
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintJob
import android.print.PrintJobInfo
import org.json.JSONObject
import android.print.PrintManager
import android.print.pdf.PrintedPdfDocument
import java.io.File

internal object KeecoPrint {
    val actions = setOf("print.pdf", "print.jobs", "print.cancel")
    private val cancellable = setOf("queued", "started", "blocked", "failed")
    private val terminal = setOf("completed", "cancelled")

    private fun ledger(task: KeecoSystemTask) = KeecoJobLedger(task.host, "print", task.account)
    private fun unavailable(): Nothing = throw KeecoDeviceData.Refused("print_unavailable")

    // PrintJobId exposes equality and Parcelable, not a stable public string. Only retain a one-way
    // fingerprint. A platform encoding change makes an active job unavailable, never a match by label.
    private fun fingerprint(job: PrintJob): String {
        val parcel = Parcel.obtain()
        return try {
            (job.id ?: unavailable()).writeToParcel(parcel, 0)
            KeecoJobLedger.digest(parcel.marshall())
        } finally { parcel.recycle() }
    }

    internal fun state(code: Int): String = when (code) {
        PrintJobInfo.STATE_CREATED -> "created"
        PrintJobInfo.STATE_QUEUED -> "queued"
        PrintJobInfo.STATE_STARTED -> "started"
        PrintJobInfo.STATE_BLOCKED -> "blocked"
        PrintJobInfo.STATE_COMPLETED -> "completed"
        PrintJobInfo.STATE_CANCELED -> "cancelled"
        PrintJobInfo.STATE_FAILED -> "failed"
        else -> "unavailable"
    }

    private fun observe(store: KeecoJobLedger, row: JSONObject, job: PrintJob?): String {
        val previous = row.getString("state")
        if (previous in terminal) return previous
        val current = job?.let { state(it.info.state) }
            ?: if (previous == "failed") previous else "unavailable"
        if (current != previous) store.save(row.put("state", current))
        return current
    }

    private fun jobs(task: KeecoSystemTask): List<PrintJob> =
        try { task.host.getSystemService(PrintManager::class.java).printJobs } catch (_: Exception) { unavailable() }

    fun list(task: KeecoSystemTask) {
        val records = ledger(task)
        val current = jobs(task).groupBy(::fingerprint)
        task.data(records.list(task.input) { row ->
            observe(records, row, current[row.optString("_system")]?.singleOrNull())
        })
    }

    private fun target(task: KeecoSystemTask): Pair<JSONObject, PrintJob> {
        val records = ledger(task)
        val row = records.find(task.input.getString("ref")) ?: unavailable()
        val job = jobs(task).singleOrNull { fingerprint(it) == row.optString("_system") }
        if (observe(records, row, job) !in cancellable || job == null) unavailable()
        return row to job
    }

    fun confirmation(task: KeecoSystemTask): String {
        val (row, _) = target(task)
        val label = when (row.getString("state")) {
            "queued" -> "排队中"
            "started" -> "打印中"
            "blocked" -> "已暂停"
            else -> "打印失败"
        }
        task.review = KeecoRecordChange.Review(row.getString("name"), listOf(
            KeecoRecordChange.Field("任务编号末 12 位", row.getString("ref").takeLast(12)),
            KeecoRecordChange.Field("状态", label, true)
        ))
        return "系统可能已打印部分页面。提交请求后，请查看最新状态，确认系统是否已取消。"
    }

    fun cancel(task: KeecoSystemTask) {
        val (row, job) = target(task)
        if (!task.active) return
        try { job.cancel() } catch (_: Exception) { unavailable() }
        val observed = runCatching { observe(ledger(task), row, job) }.getOrNull()
        if (observed == "completed") unavailable()
        task.data(KeecoJobLedger.receipt(row.getString("ref"),
            if (observed == "cancelled") "cancelled" else "cancel_requested"))
    }

    fun submit(task: KeecoSystemTask) {
        val file = File.createTempFile("print-", ".pdf", task.host.cacheDir)
        task.dispose { file.delete() }
        Thread {
            task.guard {
                val bytes = task.bytes()
                if (bytes.size < 5 || bytes.copyOfRange(0, 5).decodeToString() != "%PDF-")
                    return@guard task.fail("invalid_pdf")
                try { file.writeBytes(bytes) } finally { if (!task.active) file.delete() }
                if (!task.active) return@guard
                val count = runCatching { renderer(file).use { it.pageCount } }.getOrNull()
                if (count == null || count <= 0) return@guard task.fail("invalid_pdf")
                task.later(0) {
                    val name = KeecoDeviceData.clip(task.input.getString("name"), 180)
                        .replace(Regex("[/\\\\\\p{Cc}\\p{Cf}]"), "_").ifBlank { "file.pdf" }
                    val records = ledger(task)
                    val row = records.reserve(checkNotNull(task.jobRef), name, "created")
                    val job = try {
                        task.host.getSystemService(PrintManager::class.java).print(name, PdfAdapter(task, file, name, count), null)
                    } catch (_: Exception) {
                        records.save(row.put("state", "unavailable"))
                        return@later task.fail("print_failed")
                    }
                    records.save(row.put("_system", fingerprint(job)))
                    monitor(task, job, records, row)
                }
            }
        }.start()
    }

    private fun renderer(file: File): PdfRenderer {
        val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        try { return PdfRenderer(descriptor) }
        catch (failure: Exception) { descriptor.close(); throw failure }
    }

    private fun monitor(task: KeecoSystemTask, job: PrintJob, records: KeecoJobLedger, row: JSONObject) {
        when (val current = observe(records, row, job)) {
            "cancelled" -> task.finish("cancelled")
            "failed" -> task.fail("print_failed")
            "queued", "started", "blocked", "completed" ->
                task.data(KeecoJobLedger.receipt(row.getString("ref"), current))
            "created" -> task.later(350) { monitor(task, job, records, row) }
            else -> task.fail("print_unavailable")
        }
    }

    private class PdfAdapter(
        val task: KeecoSystemTask, val file: File, val name: String, val count: Int
    ) : PrintDocumentAdapter() {
        private lateinit var layout: PrintAttributes

        override fun onLayout(old: PrintAttributes?, updated: PrintAttributes, signal: CancellationSignal,
                              callback: LayoutResultCallback, extras: Bundle?) {
            if (signal.isCanceled || !task.active) return callback.onLayoutCancelled()
            layout = updated
            callback.onLayoutFinished(PrintDocumentInfo.Builder(name).setPageCount(count)
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).build(), old != updated)
        }

        override fun onWrite(pages: Array<PageRange>, fd: ParcelFileDescriptor,
                             signal: CancellationSignal, callback: WriteResultCallback) {
            val paper = layout
            Thread {
                try {
                    ParcelFileDescriptor.AutoCloseOutputStream(fd).use { output ->
                        if (pages.contentEquals(arrayOf(PageRange.ALL_PAGES))) {
                            file.inputStream().use { input ->
                                val chunk = ByteArray(65536)
                                while (true) {
                                    if (!task.active || signal.isCanceled) return@Thread callback.onWriteCancelled()
                                    val length = input.read(chunk)
                                    if (length < 0) break
                                    output.write(chunk, 0, length)
                                }
                            }
                        } else {
                            renderer(file).use { source ->
                                val subset = PrintedPdfDocument(task.host, paper)
                                try {
                                    for (i in 0 until count) if (pages.any { i in it.start..it.end }) {
                                        if (!task.active || signal.isCanceled) return@Thread callback.onWriteCancelled()
                                        val page = subset.startPage(i)
                                        try {
                                            source.openPage(i).use { original ->
                                                val scale = 1800.0 / maxOf(original.width, original.height)
                                                val image = Bitmap.createBitmap(maxOf(1, (original.width * scale).toInt()),
                                                    maxOf(1, (original.height * scale).toInt()), Bitmap.Config.ARGB_8888)
                                                try {
                                                    image.eraseColor(Color.WHITE)
                                                    original.render(image, null, null, PdfRenderer.Page.RENDER_MODE_FOR_PRINT)
                                                    val area = page.info.contentRect
                                                    val fit = minOf(area.width().toDouble() / image.width, area.height().toDouble() / image.height)
                                                    page.canvas.drawBitmap(image, null, Rect(0, 0, (image.width * fit).toInt(), (image.height * fit).toInt()), null)
                                                } finally { image.recycle() }
                                            }
                                        } finally { subset.finishPage(page) }
                                    }
                                    subset.writeTo(output)
                                } finally { subset.close() }
                            }
                        }
                    }
                    if (signal.isCanceled || !task.active) callback.onWriteCancelled()
                    else callback.onWriteFinished(pages)
                } catch (_: Exception) {
                    if (signal.isCanceled || !task.active) callback.onWriteCancelled()
                    else callback.onWriteFailed("无法打印所选页面")
                }
            }.start()
        }
    }
}
