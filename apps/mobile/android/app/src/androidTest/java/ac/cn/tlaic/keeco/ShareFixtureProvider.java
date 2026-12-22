package ac.cn.tlaic.keeco;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Arrays;

/** Runs under the test APK's separate UID. Only synthetic streams, no access to storage. */
public final class ShareFixtureProvider extends ContentProvider {
    public boolean onCreate() { return true; }

    private static int size(String name) {
        if ("second".equals(name)) return 65540;
        if ("large".equals(name)) return 16 * 1024 * 1024;
        if ("oversize".equals(name)) return 16 * 1024 * 1024 + 1;
        if ("empty".equals(name)) return 0;
        return 3;
    }

    public Cursor query(Uri uri, String[] projection, String where, String[] args, String order) {
        String name = uri.getLastPathSegment();
        MatrixCursor rows = new MatrixCursor(new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        rows.addRow(new Object[]{name + ".txt", "unknown".equals(name) ? null : size(name)});
        return rows;
    }
    public String getType(Uri uri) { return "text/plain"; }
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException();
        String name = uri.getLastPathSegment();
        return openPipeHelper(uri, "text/plain", null, name, (fd, address, mime, opts, label) -> {
            try (OutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(fd)) {
                if ("slow".equals(label)) Thread.sleep(600);
                int left = "short".equals(label) ? 2 : size(label);
                byte[] buffer = new byte[65536];
                Arrays.fill(buffer, "second".equals(label) ? (byte)'B' : (byte)'A');
                while (left > 0) {
                    int n = Math.min(left, buffer.length);
                    out.write(buffer, 0, n);
                    left -= n;
                }
            } catch (IOException | InterruptedException ignored) { /* Reader cancelled. */ }
        });
    }
    public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    public int delete(Uri uri, String where, String[] args) { throw new UnsupportedOperationException(); }
    public int update(Uri uri, ContentValues values, String where, String[] args) { throw new UnsupportedOperationException(); }
}
