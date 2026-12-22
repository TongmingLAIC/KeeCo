package ac.cn.tlaic.keeco

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.provider.MediaStore
import android.provider.MediaStore.Images.Media
import androidx.annotation.RequiresApi
import java.io.InputStream
import java.nio.ByteBuffer

/** The output row is owned by this application. Saving a copy never needs gallery read access. */
@RequiresApi(29)
internal object KeecoPhotoSave {
    private val extensions = mapOf("image/png" to "png", "image/jpeg" to "jpg", "image/gif" to "gif",
        "image/webp" to "webp", "image/heic" to "heic", "image/heif" to "heif")

    fun matches(expected: String, actual: String?): Boolean = expected in extensions && (expected == actual ||
        expected in setOf("image/heic", "image/heif") && actual in setOf("image/heic", "image/heif"))

    fun preview(bytes: ByteArray, type: String): Bitmap =
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
            require(matches(type, info.mimeType))
            val width = info.size.width
            val height = info.size.height
            val longest = maxOf(width, height)
            if (longest > 1024) decoder.setTargetSize(maxOf(1, width * 1024 / longest), maxOf(1, height * 1024 / longest))
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }

    fun identical(stream: InputStream, bytes: ByteArray): Boolean {
        val buffer = ByteArray(65536)
        var offset = 0
        while (offset < bytes.size) {
            val count = stream.read(buffer, 0, minOf(buffer.size, bytes.size - offset))
            if (count < 1) return false
            for (index in 0 until count) if (buffer[index] != bytes[offset + index]) return false
            offset += count
        }
        return stream.read() == -1
    }

    fun save(context: Context, type: String, bytes: ByteArray, alive: () -> Boolean, beforePublish: () -> Unit) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(Media.DISPLAY_NAME, "KeeCo." + extensions.getValue(type))
            put(Media.MIME_TYPE, type)
            put(Media.RELATIVE_PATH, "Pictures/KeeCo")
            put(Media.IS_PENDING, 1)
        }
        check(alive())
        val collection = Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val uri = checkNotNull(resolver.insert(collection, values))
        var publishing = false
        val pending = Media.OWNER_PACKAGE_NAME + " = ? AND " + Media.IS_PENDING + " = 1"
        val owner = arrayOf(context.packageName)
        try {
            check(alive())
            checkNotNull(resolver.openOutputStream(uri, "w")).use { it.write(bytes) }
            check(alive())
            check(checkNotNull(resolver.openInputStream(uri)).use { identical(it, bytes) })
            beforePublish()
            publishing = true
            val update = ContentValues().apply { put(Media.IS_PENDING, 0) }
            check(resolver.update(uri, update, pending, owner) == 1)
            val columns = arrayOf(Media.OWNER_PACKAGE_NAME, Media.IS_PENDING, Media.SIZE, Media.MIME_TYPE)
            checkNotNull(resolver.query(uri, columns, null, null, null)).use {
                check(it.count == 1 && it.moveToFirst() && it.getString(0) == context.packageName &&
                    !it.isNull(1) && it.getInt(1) == 0 && it.getLong(2) == bytes.size.toLong() && matches(type, it.getString(3)))
            }
            check(checkNotNull(resolver.openInputStream(uri)).use { identical(it, bytes) })
        } finally {
            // A failed binder reply can still mean publication succeeded.
            if (!publishing) runCatching { resolver.delete(uri, pending, owner) }
        }
    }
}
