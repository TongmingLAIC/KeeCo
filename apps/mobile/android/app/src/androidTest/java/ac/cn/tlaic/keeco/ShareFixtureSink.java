package ac.cn.tlaic.keeco;

import android.app.Activity;
import android.os.Bundle;

/** This test target never opens the URI or reads, stores, or forwards the payload. */
public final class ShareFixtureSink extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        finish();
    }
}
