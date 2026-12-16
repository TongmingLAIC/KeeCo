package ac.cn.tlaic.keeco.trusted.shizuku;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
interface IKeecoDeviceExecution {
    void connect(IBinder owner, String secret) = 0;
    String query(String secret, long sequence, long deadlineElapsedMs, String request) = 1;
    String execute(String secret, long sequence, long deadlineElapsedMs, String request) = 2;
    ParcelFileDescriptor frame(String secret, long sequence, long deadlineElapsedMs, String frameRef) = 3;
    void renewWindow(String secret, long sequence, long deadlineElapsedMs, String binding, long fence) = 4;
    boolean setting(String secret, long sequence, long deadlineElapsedMs, String key, boolean value) = 5;
    // Shizuku's documented UserService destruction transaction. Own process only.
    void destroy() = 16777114;
}
