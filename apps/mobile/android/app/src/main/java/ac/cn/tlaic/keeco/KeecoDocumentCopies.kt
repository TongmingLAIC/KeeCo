package ac.cn.tlaic.keeco

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Process
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document

internal class KeecoDocumentCopies(
    context: Context,
    private val tree: Uri,
    private val batch: KeecoExportBatch
) {
    private val resolver = context.contentResolver
    private val root = DocumentsContract.getTreeDocumentId(tree)
    private val parent = DocumentsContract.buildDocumentUriUsingTree(tree, root)
    private val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, root)

    init {
        check(batch.active())
        val authority = requireNotNull(tree.authority)
        require(tree.scheme == ContentResolver.SCHEME_CONTENT && authority.isNotBlank() && root.isNotEmpty())
        require(!authority.startsWith(context.packageName + ".") && authority != context.packageName)
        require(tree == DocumentsContract.buildTreeDocumentUri(authority, root))
        require(context.checkUriPermission(tree, Process.myPid(), Process.myUid(),
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED)
    }

    private class Children {
        val ids = HashSet<String>()
        val names = HashSet<String>()
    }

    private fun existing(newId: String? = null, newName: String? = null): Children {
        check(batch.active())
        val result = Children()
        var listed = false
        val projection = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME)
        requireNotNull(resolver.query(children, projection, null, null, null)).use { cursor ->
            while (cursor.moveToNext()) {
                check(batch.active())
                val id = requireNotNull(cursor.getString(0))
                val name = requireNotNull(cursor.getString(1))
                if (id == newId) {
                    check(name == newName && !listed)
                    listed = true
                }
                result.ids.add(id)
                result.names.add(KeecoExportBatch.key(name))
            }
            check(!cursor.extras.getBoolean(DocumentsContract.EXTRA_LOADING))
            check(!cursor.extras.containsKey(DocumentsContract.EXTRA_ERROR))
        }
        check(newId == null || listed)
        return result
    }

    private fun validate(uri: Uri, id: String, existing: Children, size: Int): String {
        check(batch.active())
        val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_SIZE, Document.COLUMN_MIME_TYPE)
        return requireNotNull(resolver.query(uri, columns, null, null, null)).use { cursor ->
            check(cursor.moveToFirst() && cursor.getString(0) == id)
            val name = requireNotNull(cursor.getString(1))
            check(name.isNotBlank() && KeecoExportBatch.key(name) !in existing.names)
            check(cursor.getString(3) != Document.MIME_TYPE_DIR)
            if (!cursor.isNull(2)) check(cursor.getLong(2) == size.toLong())
            else if (size == 0) {
                check(batch.active())
                requireNotNull(resolver.openInputStream(uri)).use { check(batch.active() && it.read() == -1) }
            }
            check(!cursor.moveToNext())
            name
        }
    }

    fun copy(parts: List<KeecoOutgoingFiles.Part>, bytes: KeecoChunkBuffer) {
        require(parts.size == batch.total && parts.sumOf { it.size } == bytes.size())
        val created = Children()
        var previous = existing()
        var offset = 0
        for ((index, part) in parts.withIndex()) {
            check(batch.active())
            previous.ids.addAll(created.ids)
            previous.names.addAll(created.names)
            val name = KeecoExportBatch.availableName(part.name, previous.names)
            batch.creating(index)
            val child = requireNotNull(DocumentsContract.createDocument(resolver, parent, part.type, name))
            val id = DocumentsContract.getDocumentId(child)
            // Providers choose document IDs and may adjust the name. Never open an old or foreign URI for writing.
            check(id.isNotBlank() && id != root && id !in previous.ids)
            check(child == DocumentsContract.buildDocumentUriUsingTree(tree, id))
            check(batch.active())
            val actual = validate(child, id, previous, 0)
            val updated = existing(id, actual)
            check(batch.active())
            requireNotNull(resolver.openOutputStream(child, "w")).use {
                batch.write(bytes, offset, part.size, it)
                check(batch.active())
                it.flush()
            }
            check(batch.active())
            check(validate(child, id, previous, part.size) == actual)
            check(batch.active())
            requireNotNull(resolver.openInputStream(child)).use { batch.verify(bytes, offset, part.size, it) }
            batch.verified(index)
            created.ids.add(id)
            created.names.add(KeecoExportBatch.key(actual))
            previous = updated
            offset += part.size
        }
    }
}
