package ac.cn.tlaic.keeco

import android.database.Cursor
import android.database.MatrixCursor
import android.os.Binder
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.system.ErrnoException
import android.system.OsConstants
import androidx.annotation.RequiresApi
import java.io.FileNotFoundException

class KeecoDocumentsProvider : DocumentsProvider() {
    private val authority get() = requireNotNull(context).packageName + ".published"
    private val rootColumns = arrayOf(Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_FLAGS,
        Root.COLUMN_TITLE, Root.COLUMN_ICON, Root.COLUMN_MIME_TYPES)
    private val fileColumns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE,
        Document.COLUMN_DISPLAY_NAME, Document.COLUMN_SIZE, Document.COLUMN_FLAGS)
    private val files get() = KeecoPublishedDocuments
    private val title = "KeeCo 临时共享"

    override fun onCreate() = true

    private fun MatrixCursor.append(values: Map<String, Any>) = addRow(columnNames.map { values[it] })

    override fun queryRoots(projection: Array<out String>?): Cursor =
        MatrixCursor(projection ?: rootColumns).apply {
            if (Build.VERSION.SDK_INT >= 26) files.root()?.let { id ->
                append(mapOf(Root.COLUMN_ROOT_ID to id, Root.COLUMN_DOCUMENT_ID to id,
                    Root.COLUMN_TITLE to title, Root.COLUMN_MIME_TYPES to "*/*",
                    Root.COLUMN_ICON to R.mipmap.ic_launcher, Root.COLUMN_FLAGS to Root.FLAG_LOCAL_ONLY))
            }
            setNotificationUri(requireNotNull(context).contentResolver, DocumentsContract.buildRootsUri(authority))
        }

    private fun MatrixCursor.addFile(file: KeecoPublishedDocuments.Document) {
        append(mapOf(Document.COLUMN_DOCUMENT_ID to file.id, Document.COLUMN_DISPLAY_NAME to file.name,
            Document.COLUMN_MIME_TYPE to file.type, Document.COLUMN_SIZE to file.size, Document.COLUMN_FLAGS to 0))
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor =
        MatrixCursor(projection ?: fileColumns).apply {
            if (documentId == files.root()) {
                append(mapOf(Document.COLUMN_DOCUMENT_ID to documentId, Document.COLUMN_DISPLAY_NAME to title,
                    Document.COLUMN_MIME_TYPE to Document.MIME_TYPE_DIR,
                    Document.COLUMN_FLAGS to if (Build.VERSION.SDK_INT >= 30) Document.FLAG_DIR_BLOCKS_OPEN_DOCUMENT_TREE else 0))
            } else addFile(files.document(documentId))
        }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor =
        MatrixCursor(projection ?: fileColumns).apply {
            for (file in files.children(parentDocumentId)) addFile(file)
            setNotificationUri(requireNotNull(context).contentResolver,
                DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId))
        }

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        if (mode != "r" || Build.VERSION.SDK_INT < 26) throw FileNotFoundException()
        signal?.throwIfCanceled()
        files.open(documentId)
        val identity = Binder.clearCallingIdentity()
        try { return openOnce(documentId) }
        catch (_: Exception) { files.release(documentId); throw FileNotFoundException() }
        finally { Binder.restoreCallingIdentity(identity) }
    }

    // A normal file descriptor could outlive revocation. Proxy reads consult the lease for every chunk.
    private val worker by lazy { Handler(HandlerThread("KeeCoDocuments").apply { start() }.looper) }

    @RequiresApi(26)
    private fun openOnce(id: String): ParcelFileDescriptor {
        val manager = requireNotNull(context).getSystemService(StorageManager::class.java)
        return manager.openProxyFileDescriptor(ParcelFileDescriptor.MODE_READ_ONLY,
            object : ProxyFileDescriptorCallback() {
                override fun onGetSize(): Long = try { files.document(id).size.toLong() }
                    catch (_: FileNotFoundException) { throw ErrnoException("stat", OsConstants.EBADF) }
                override fun onRead(offset: Long, size: Int, data: ByteArray) = files.read(id, offset, size, data)
                override fun onRelease() { files.release(id) }
            }, worker)
    }
}
