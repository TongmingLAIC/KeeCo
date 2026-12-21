package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoPhotoSaveTest {
    @Test fun handoverIsBoundToExactReviewedBytesAndTypeEvenForSameSizeUpdates() {
        val bytes = byteArrayOf(1, 2, 3)
        val original = KeecoDeviceFile(bytes, "video/mp4", "test.mp4")
        val review = KeecoMediaReview(original)
        assertTrue(review.matches(KeecoDeviceFile(bytes.clone(), original.mediaType, original.name)))
        assertFalse(review.matches(KeecoDeviceFile(bytes, "video/3gpp", original.name)))
        assertFalse(review.matches(KeecoDeviceFile(bytes, original.mediaType, "other.mp4")))
        bytes[1]++
        assertFalse(review.matches(original))
    }
    @Test fun formatMustDescribeTheDecodedCopy() {
        for (type in listOf("image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"))
            assertTrue(KeecoPhotoSave.matches(type, type))
        assertTrue(KeecoPhotoSave.matches("image/heic", "image/heif"))
        assertFalse(KeecoPhotoSave.matches("image/png", null))
        assertFalse(KeecoPhotoSave.matches("image/png", "image/jpeg"))
        assertFalse(KeecoPhotoSave.matches("image/svg+xml", "image/svg+xml"))
    }
    @Test fun readbackMustExactlyMatchEveryChunkAndEndOfFile() {
        val bytes = ByteArray(132009) { (13 * it).toByte() }
        assertTrue(KeecoPhotoSave.identical(bytes.inputStream(), bytes))
        assertFalse(KeecoPhotoSave.identical(bytes.copyOf(bytes.size - 1).inputStream(), bytes))
        assertFalse(KeecoPhotoSave.identical(bytes.copyOf(bytes.size + 1).inputStream(), bytes))
        assertFalse(KeecoPhotoSave.identical(bytes.clone().apply { this[65536]++ }.inputStream(), bytes))
    }
}
