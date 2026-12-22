package ac.cn.tlaic.keeco;

import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.widget.TextView;

/** A synthetic foreground document in the separate test package, for isolated system invocations. */
public final class AssistFixtureActivity extends Activity {
    private static final String EXCERPT = "本周五下午三点，在一号会议室讨论项目计划。";

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (!"ac.cn.tlaic.keeco.acceptance.test".equals(getPackageName()) || !"sdk_phone64_arm64".equals(Build.PRODUCT)) {
            finish();
            return;
        }
        TextView document = new TextView(this);
        document.setTextSize(20);
        document.setPadding(64, 224, 64, 64);
        document.setText("会议安排\n\n" + EXCERPT);
        setContentView(document);
    }

    @Override public void onProvideAssistData(Bundle data) {
        super.onProvideAssistData(data);
        data.putString(Intent.EXTRA_TEXT, EXCERPT);
    }
}
