package ac.cn.tlaic.keeco

import org.junit.Assert.*
import org.junit.Test

class KeecoSystemTaskTest {
    @Test fun onlyExplicitTaskApprovalsMayReplaceTheDeviceSheet() {
        val actions = KeecoSystemTask.actions
        assertEquals(actions.size, actions.distinct().size)
        assertEquals(setOf("camera.capture", "audio.record", "screen.record", "speech.recognize", "speech.speak",
            "notifications.read", "steps.counter", "usb.read", "mediaSessions.read", "clock.alarm", "timer.start",
            "maps.lookup", "maps.open", "note.create", "app.open", "downloads.open", "downloads.list", "print.jobs",
            "bluetooth.pick"), actions.intersect(KeecoDeviceData.approvable))
        assertTrue(KeecoDeviceData.approvable.intersect(setOf("alarm.set", "alarm.cancel", "event.update", "contact.update",
            "event.delete", "contact.delete", "notification.cancel", "provider.publish", "downloads.save", "downloads.start",
            "downloads.cancel", "print.pdf", "print.cancel", "health.summary", "health.steps")).isEmpty())
        assertTrue(actions.containsAll(listOf("audio.record", "screen.record", "camera.capture", "health.summary", "health.steps", "notification.cancel")))
        assertTrue(KeecoDeviceNotifications.scoped.containsAll(listOf("notification.schedule", "notifications.read",
            "notification.cancel", "alarms.read", "alarm.cancel")))
    }

    @Test fun minimumGrantsNeverRequestWriteOrPreciseAccess() {
        assertEquals("android.permission.READ_CALENDAR", KeecoDeviceAccess.minimum("calendar"))
        assertEquals("android.permission.READ_CONTACTS", KeecoDeviceAccess.minimum("contacts"))
        assertEquals("android.permission.ACCESS_COARSE_LOCATION", KeecoDeviceAccess.minimum("location"))
        for (other in listOf("photos", "calendar.write", "contacts.write", "location.precise", ""))
            assertNull(KeecoDeviceAccess.minimum(other))
    }

    @Test fun expansionOnlyAcceptsTheMatchingLimitedScope() {
        for (name in listOf("calendar", "contacts")) {
            val (read, write) = KeecoDeviceAccess.runtime(name)
            assertArrayEquals(arrayOf(write), KeecoDeviceAccess.expansion(name, "read"))
            assertArrayEquals(arrayOf(read), KeecoDeviceAccess.expansion(name, "write"))
            assertNull(KeecoDeviceAccess.expansion(name, "approximate"))
        }
        assertArrayEquals(arrayOf("android.permission.ACCESS_COARSE_LOCATION", "android.permission.ACCESS_FINE_LOCATION"),
            KeecoDeviceAccess.expansion("location", "approximate"))
        assertNull(KeecoDeviceAccess.expansion("location", "read"))
        assertNull(KeecoDeviceAccess.expansion("photos", "images"))
    }

    @Test fun partialMediaPermissionNarrowsEveryCollection() {
        val photos = KeecoDeviceAccess.VisualMedia(true, false, false)
        val videos = KeecoDeviceAccess.VisualMedia(false, true, false)
        assertFalse(photos.full || videos.full)
        assertTrue(photos.any && videos.any)
        assertEquals("media_type = 1", photos.filter(null))
        assertNull(photos.filter("video"))
        assertEquals("media_type = 3", videos.filter(null))
        assertNull(videos.filter("photo"))
        val selected = KeecoDeviceAccess.VisualMedia(false, false, true)
        assertEquals("images", photos.limitedTo)
        assertEquals("videos", videos.limitedTo)
        assertNull(selected.limitedTo)
        assertNull(photos.copy(selected = true).limitedTo)
        assertNull(videos.copy(selected = true).limitedTo)
        assertNull(photos.copy(videos = true).limitedTo)
        assertTrue(selected.any)
        assertTrue(selected.canReselect)
        assertFalse(photos.canReselect || videos.canReselect)
        assertFalse(photos.copy(selected = true).canReselect || videos.copy(selected = true).canReselect)
        assertFalse(KeecoDeviceAccess.VisualMedia(true, true, true).canReselect)
        assertFalse(KeecoDeviceAccess.VisualMedia(false, false, false).canReselect)
        assertFalse(selected.full)
        assertEquals("media_type IN (1,3)", selected.filter(null))
        assertEquals("media_type = 1", selected.filter("photo"))
        assertEquals("media_type = 3", selected.filter("video"))
        assertNull(KeecoDeviceAccess.VisualMedia(false, false, false).filter(null))
        assertTrue(KeecoDeviceAccess.VisualMedia(true, true, false).full)
    }

    @Test fun healthTimeIncludesOnlyTheUnionOfReportedIntervals() {
        assertEquals(0.0, elapsedMinutes(emptyList()), 0.0)
        val spans = listOf(120000L to 180000L, 0L to 60000L, 30000L to 90000L, 0L to 60000L, 45000L to 50000L)
        assertEquals(2.5, elapsedMinutes(spans), 0.0)
        assertEquals(2.5, elapsedMinutes(spans.reversed()), 0.0)
    }
}
