package ac.cn.tlaic.keeco

import android.print.PrintJobInfo
import java.net.InetAddress
import org.junit.Assert.*
import org.junit.Test

class KeecoDownloadSourceTest {
    @Test fun permitsOnlyPublicDomainSyntaxAndSimpleFileNames() {
        for (url in listOf("https://files.example.org/a.pdf", "https://EXAMPLE.com/文档/报告.pdf", "https://example.com"))
            assertNotNull(url, KeecoDownloadSource.parse(url))
        for (url in listOf(
            "http://files.example.com/a", "https://127.0.0.1", "https://[::1]/a", "https://0x7f000001/",
            "https://foo.local/a", "https://foo.INTERNAL", "https://name:pass@example.org/a", "https://example.org:443/a",
            "https://example.org/path?a=b", "https://example.org/#secret", "https://xn--foo.org/x",
            "https://example.org/a\nb", "https://example.org/path\\a", "https://x..example.org/x",
            "https://example.com/\u202e", "https://example.org/" + "x".repeat(2048)
        )) assertNull(url, KeecoDownloadSource.parse(url))
        for (name in listOf(".a", "..", "", "a/", "a\\b", "a\nb", "\u202er", "a ", "x".repeat(181)))
            assertFalse(name, KeecoDownloadSource.validName(name))
        assertTrue(KeecoDownloadSource.validName("公开文件 01.pdf"))
    }

    @Test fun rejectsMixedAnswersTranslatedNetworksAndUnapprovedHostsBeforeAnyConnection() {
        val public = InetAddress.getByAddress(byteArrayOf(8, 8, 8, 8))
        val host = "files.example.org"
        val resolved = KeecoDownloadSource.addresses(host, host, arrayOf(public))
        assertSame(public, resolved.single())
        assertTrue(runCatching { KeecoDownloadSource.addresses(host, "other.example.org", arrayOf(public)) }.isFailure)
        assertTrue(runCatching { KeecoDownloadSource.addresses(host, host, emptyArray()) }.isFailure)
        for (literal in listOf(
            "0.0.0.0", "10.10.0.1", "100.64.10.3", "127.0.0.1", "169.254.169.254", "172.16.0.3",
            "192.0.0.1", "192.0.2.9", "192.88.99.1", "192.168.1.3", "198.18.0.1", "198.51.100.3",
            "203.0.113.2", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1",
            "2002:7f00:1::1", "2001:db8::1", "2001::1", "64:ff9b::10.0.0.1", "3fff::1"
        )) {
            val blocked = InetAddress.getByName(literal)
            assertFalse(literal, KeecoDownloadSource.publicAddress(blocked))
            assertTrue(literal, runCatching { KeecoDownloadSource.addresses(host, host, arrayOf(public, blocked)) }
                .exceptionOrNull() is KeecoDownloadSource.Failure)
        }
        assertTrue(KeecoDownloadSource.publicAddress(InetAddress.getByName("2606:4700:4700::1111")))
    }

    @Test fun distinguishesEverySystemPrintStateAndUsesUtc() {
        val states = mapOf(
            PrintJobInfo.STATE_CREATED to "created", PrintJobInfo.STATE_STARTED to "started",
            PrintJobInfo.STATE_QUEUED to "queued", PrintJobInfo.STATE_FAILED to "failed",
            PrintJobInfo.STATE_BLOCKED to "blocked", PrintJobInfo.STATE_COMPLETED to "completed",
            PrintJobInfo.STATE_CANCELED to "cancelled", -1 to "unavailable")
        for ((code, state) in states) assertEquals(state, KeecoPrint.state(code))
        assertEquals("1970-01-01T00:00:00.123Z", KeecoJobLedger.stamp(123))
    }
}
