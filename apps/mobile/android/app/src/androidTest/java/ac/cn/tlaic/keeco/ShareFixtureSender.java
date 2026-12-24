package ac.cn.tlaic.keeco;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;

import java.util.ArrayList;
import java.util.Arrays;

/** Shell-only source for real grant, resolution and launch tests in a disposable AOSP emulator. */
public final class ShareFixtureSender extends Activity {
    private static final String TARGET = "ac.cn.tlaic.keeco.acceptance";
    private Uri fixture(String label) {
        return Uri.parse("content://fixture." + getPackageName() + ".shares/" + label);
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            if (!(TARGET + ".test").equals(getPackageName()) || !"sdk_phone64_arm64".equals(Build.PRODUCT)) return;
            String mode = getIntent().getStringExtra("mode");
            if ("grant".equals(mode)) {
                for (String name : new String[]{"first", "second", "short", "slow", "large", "oversize", "empty", "unknown",
                        "a", "b", "c", "d", "e", "f", "g"})
                    grantUriPermission(TARGET, fixture(name), Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } else if ("multiple".equals(mode) || "chooser".equals(mode)) {
                boolean chooser = "chooser".equals(mode);
                Uri first = fixture(chooser ? "first" : "slow"), second = fixture("second");
                Intent send = new Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain")
                    .putParcelableArrayListExtra(Intent.EXTRA_STREAM, new ArrayList<>(Arrays.asList(first, second)))
                    .putExtra(Intent.EXTRA_TEXT, chooser ? "从 Android 分享的两份示例文件。" : "KeeCo share fixture")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                ClipData clip = ClipData.newRawUri("files", first);
                clip.addItem(new ClipData.Item(second));
                send.setClipData(clip);
                startActivity(chooser ? Intent.createChooser(send, null) : send.setPackage(TARGET));
            }
        } finally { finish(); }
    }
}
