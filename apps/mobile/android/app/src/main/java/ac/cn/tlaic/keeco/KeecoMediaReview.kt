package ac.cn.tlaic.keeco

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import androidx.annotation.RequiresApi
import java.security.MessageDigest

/** A MediaStore row or a cached thumbnail alone cannot identify the bytes that were previewed. */
internal class KeecoMediaReview(file: KeecoDeviceFile) {
    private val digest = sha256(file.bytes)
    private val type = file.mediaType
    private val name = file.name

    private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)

    fun matches(file: KeecoDeviceFile): Boolean =
        file.mediaType == type && file.name == name && digest.contentEquals(sha256(file.bytes))

    companion object {
        @RequiresApi(28)
        fun preview(file: KeecoDeviceFile): Bitmap {
            val bytes = file.bytes
            if (file.mediaType == "image/jpeg") {
                val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
                options.inJustDecodeBounds = false
                options.inSampleSize = if (maxOf(options.outWidth, options.outHeight) > 1024) 2 else 1
                return checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options))
            }
            val reader = MediaMetadataRetriever()
            try {
                // Decode the reviewed payload, not MediaStore's potentially stale thumbnail.
                reader.setDataSource(object : MediaDataSource() {
                    override fun close() = Unit
                    override fun getSize() = bytes.size.toLong()
                    override fun readAt(position: Long, target: ByteArray, offset: Int, size: Int): Int {
                        if (size == 0) return 0
                        if (position !in 0 until bytes.size.toLong()) return -1
                        val start = position.toInt()
                        val count = minOf(size, bytes.size - start)
                        bytes.copyInto(target, offset, start, start + count)
                        return count
                    }
                })
                return checkNotNull(reader.getScaledFrameAtTime(-1, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 1024, 1024))
            } finally { reader.release() }
        }
    }
}
