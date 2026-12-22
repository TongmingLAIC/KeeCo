package ac.cn.tlaic.keeco;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.health.connect.HealthConnectException;
import android.health.connect.HealthConnectManager;
import android.health.connect.HealthPermissions;
import android.health.connect.InsertRecordsResponse;
import android.health.connect.datatypes.ExerciseSessionRecord;
import android.health.connect.datatypes.ExerciseSessionType;
import android.health.connect.datatypes.HeartRateRecord;
import android.health.connect.datatypes.Metadata;
import android.health.connect.datatypes.Record;
import android.health.connect.datatypes.SleepSessionRecord;
import android.health.connect.datatypes.StepsRecord;
import android.health.connect.datatypes.WeightRecord;
import android.health.connect.datatypes.units.Mass;
import android.net.ConnectivityManager;
import android.os.Build;
import android.os.Bundle;
import android.os.OutcomeReceiver;
import android.widget.TextView;
import java.time.Instant;
import java.util.List;

/** Runs under the test APK's own UID. The app under test must never hold write permissions. */
@androidx.annotation.RequiresApi(36)
public final class HealthFixtureActivity extends Activity {
    private static final String[] WRITE = {
        HealthPermissions.WRITE_STEPS, HealthPermissions.WRITE_HEART_RATE, HealthPermissions.WRITE_WEIGHT,
        HealthPermissions.WRITE_SLEEP, HealthPermissions.WRITE_EXERCISE
    };
    private TextView status;

    private boolean isolated() {
        return Build.VERSION.SDK_INT == 36 && "sdk_phone64_arm64".equals(Build.PRODUCT)
            && "ranchu".equals(Build.HARDWARE) && "ac.cn.tlaic.keeco.acceptance.test".equals(getPackageName())
            && getSystemService(ConnectivityManager.class).getActiveNetwork() == null;
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (!isolated()) { finish(); return; }
        status = new TextView(this);
        status.setPadding(70, 240, 70, 60);
        status.setTextSize(18);
        status.setText("Offline Health Connect test only. Writes synthetic records to the disposable Android emulator.");
        setContentView(status);
        if (!"ac.cn.tlaic.keeco.SEED_HEALTH".equals(getIntent().getAction()) || state != null) return;
        requestPermissions(WRITE, 42);
    }

    private static Metadata metadata(String id) {
        return new Metadata.Builder().setClientRecordId("keeco-acceptance-" + id)
            .setRecordingMethod(Metadata.RECORDING_METHOD_MANUAL_ENTRY).build();
    }

    @Override public void onRequestPermissionsResult(int code, String[] names, int[] grants) {
        super.onRequestPermissionsResult(code, names, grants);
        if (!isolated() || code != 42) return;
        for (String permission : WRITE) {
            if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
                status.setText("Fixture permission denied");
                return;
            }
        }
        long time = getIntent().getLongExtra("baseMs", 0);
        long now = System.currentTimeMillis();
        if (time < now - 86400000L || time > now - 3600000L) return;
        Instant base = Instant.ofEpochMilli(time);
        List<Record> data = List.of(
            new StepsRecord.Builder(metadata("s0"), base, base.plusSeconds(60), 0).build(),
            new StepsRecord.Builder(metadata("s1"), base.plusSeconds(60), base.plusSeconds(120), 112).build(),
            new StepsRecord.Builder(metadata("s2"), base.plusSeconds(120), base.plusSeconds(180), 230).build(),
            new HeartRateRecord.Builder(metadata("pulse"), base, base.plusSeconds(180), List.of(
                new HeartRateRecord.HeartRateSample(72, base.plusSeconds(15)),
                new HeartRateRecord.HeartRateSample(78, base.plusSeconds(90)))).build(),
            new WeightRecord.Builder(metadata("w1"), base, Mass.fromGrams(72500)).build(),
            new WeightRecord.Builder(metadata("w2"), base.plusSeconds(60), Mass.fromGrams(73000)).build(),
            new SleepSessionRecord.Builder(metadata("rest"), base, base.plusSeconds(900)).build(),
            new ExerciseSessionRecord.Builder(metadata("walk"), base.plusSeconds(1500), base.plusSeconds(2100),
                ExerciseSessionType.EXERCISE_SESSION_TYPE_WALKING).build()
        );
        getSystemService(HealthConnectManager.class).insertRecords(data, getMainExecutor(),
            new OutcomeReceiver<InsertRecordsResponse, HealthConnectException>() {
                @Override public void onResult(InsertRecordsResponse result) {
                    status.setText("Synthetic Health Connect records: " + result.getRecords().size());
                }
                @Override public void onError(HealthConnectException error) {
                    status.setText("Fixture insertion failed (" + error.getErrorCode() + ")");
                }
            });
    }
}
