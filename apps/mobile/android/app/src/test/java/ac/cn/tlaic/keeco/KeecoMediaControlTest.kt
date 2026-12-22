package ac.cn.tlaic.keeco

import android.media.session.MediaSession
import android.media.session.PlaybackState
import org.junit.Assert.*
import org.junit.Test

class KeecoMediaControlTest {
    @Test fun playAndPauseNeedTheRequestedState() {
        for (value in listOf("playing", "paused", "stopped", "other", "unknown")) {
            assertEquals(value == "playing", KeecoMediaControl.confirmed("play", value, 1, 2))
            assertEquals(value == "paused", KeecoMediaControl.confirmed("pause", value, 1, 2))
        }
    }

    @Test fun skippingNeedsTwoKnownDifferentQueueIds() {
        val unknown = MediaSession.QueueItem.UNKNOWN_ID.toLong()
        for (direction in listOf("next", "previous")) {
            assertTrue(KeecoMediaControl.confirmed(direction, "playing", 0, 12))
            assertTrue(KeecoMediaControl.confirmed(direction, "paused", 9, 3))
            assertFalse(KeecoMediaControl.confirmed(direction, "playing", 9, 9))
            for (missing in listOf(unknown, null)) {
                assertFalse(KeecoMediaControl.confirmed(direction, "paused", missing, 1))
                assertFalse(KeecoMediaControl.confirmed(direction, "playing", 2, missing))
            }
        }
    }

    @Test fun absentAndTransientStatesHaveDistinctMeanings() {
        assertEquals("unknown", KeecoMediaControl.state(null))
        assertEquals("other", KeecoMediaControl.state(PlaybackState.STATE_BUFFERING))
        assertEquals("other", KeecoMediaControl.state(PlaybackState.STATE_FAST_FORWARDING))
        assertEquals("stopped", KeecoMediaControl.state(PlaybackState.STATE_STOPPED))
        assertEquals("paused", KeecoMediaControl.state(PlaybackState.STATE_PAUSED))
        assertEquals("playing", KeecoMediaControl.state(PlaybackState.STATE_PLAYING))
    }
}
