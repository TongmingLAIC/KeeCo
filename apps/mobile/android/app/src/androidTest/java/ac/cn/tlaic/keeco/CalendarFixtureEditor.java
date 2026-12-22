package ac.cn.tlaic.keeco;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.provider.CalendarContract;
import android.provider.CalendarContract.Events;
import android.widget.TextView;

/** A receiver in the test APK. Its exported aliases are disabled outside the isolated test. */
public final class CalendarFixtureEditor extends Activity {
    private static boolean isolated(Context context) {
        return "ac.cn.tlaic.keeco.acceptance.test".equals(context.getPackageName()) &&
                "sdk_phone64_arm64".equals(Build.PRODUCT);
    }

    public static final class Configure extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent input) {
            if (!isolated(context)) return;
            int count = input.getIntExtra("count", 0);
            String[] names = {"CalendarPrimary", "CalendarSecondary"};
            for (int i = 0; i < names.length; i++) {
                ComponentName alias = new ComponentName(context, "ac.cn.tlaic.keeco.test." + names[i]);
                context.getPackageManager().setComponentEnabledSetting(alias, i < count
                        ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                        : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, PackageManager.DONT_KILL_APP);
            }
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        Intent draft = getIntent();
        if (!isolated(this) || !Intent.ACTION_INSERT.equals(draft.getAction()) ||
                !Events.CONTENT_URI.equals(draft.getData()) ||
                !"vnd.android.cursor.dir/event".equals(draft.getType()) ||
                !"KeeCo 日历交接验收".equals(draft.getStringExtra(Events.TITLE)) ||
                !"会议室 B".equals(draft.getStringExtra(Events.EVENT_LOCATION)) ||
                !"测试草稿".equals(draft.getStringExtra(Events.DESCRIPTION)) ||
                draft.getLongExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, -1) != 1893488400000L ||
                draft.getLongExtra(CalendarContract.EXTRA_EVENT_END_TIME, -1) != 1893492000000L) {
            finish();
            return;
        }
        TextView result = new TextView(this);
        result.setTextSize(18);
        result.setPadding(56, 180, 56, 64);
        result.setText("仅用于测试的日历接收器\n\n" + draft.getStringExtra(Events.TITLE) +
                "\n" + draft.getStringExtra(Events.EVENT_LOCATION) + "\n" +
                draft.getStringExtra(Events.DESCRIPTION) + "\n\n已核对起止时间与字段。未写入日历。");
        setContentView(result);
    }
}
