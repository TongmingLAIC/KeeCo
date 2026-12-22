package ac.cn.tlaic.keeco;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.widget.TextView;

/** A test-only editor that recognizes a single synthetic draft and never saves anything. */
public final class NoteFixtureEditor extends Activity {
    private static boolean isolated(Context context) {
        return "ac.cn.tlaic.keeco.acceptance.test".equals(context.getPackageName()) &&
                "sdk_phone64_arm64".equals(Build.PRODUCT) && "ranchu".equals(Build.HARDWARE);
    }

    public static final class Configure extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent input) {
            if (!isolated(context)) return;
            String[] names = {"NotePlain", "NoteUntyped", "NoteSystem", "NoteSystemPlain"};
            for (String name : names) {
                ComponentName alias = new ComponentName(context, "ac.cn.tlaic.keeco.test." + name);
                context.getPackageManager().setComponentEnabledSetting(alias, name.equals(input.getStringExtra("target"))
                        ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                        : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, PackageManager.DONT_KILL_APP);
            }
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        Intent draft = getIntent();
        String title = draft.getStringExtra("com.google.android.gms.actions.extra.NAME");
        String body = draft.getStringExtra("com.google.android.gms.actions.extra.TEXT");
        if (!isolated(this) || !"周五会议准备".equals(title) || !"带上白板笔和材料清单。".equals(body) ||
                !title.equals(draft.getStringExtra(Intent.EXTRA_TITLE)) ||
                !title.equals(draft.getStringExtra(Intent.EXTRA_SUBJECT)) ||
                !body.equals(draft.getStringExtra(Intent.EXTRA_TEXT))) {
            finish();
            return;
        }
        TextView result = new TextView(this);
        result.setTextSize(20);
        result.setPadding(60, 205, 60, 70);
        String source = "android.intent.action.CREATE_NOTE".equals(draft.getAction()) ? "Android" : "Google NoteIntents";
        String mime = draft.getType() == null ? "未指定 MIME 类型" : "text/plain";
        result.setText("笔记接收测试\n\n" + title + "\n" + body + "\n\n" + source + "\n" + mime +
                "\n\n标题与正文核对通过，未保存笔记。");
        setContentView(result);
    }
}
