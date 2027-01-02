import com.dokar.quickjs.QuickJs;
import java.io.DataOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import kotlinx.coroutines.Dispatchers;

/** Only the signed APK carries the result. The compiler runs in a separate build JVM. */
class CompileTrusted {
    public static void main(String[] args) throws Exception {
        var source = Path.of(args[0]);
        var output = Path.of(args[1]);
        var sha = MessageDigest.getInstance("SHA-256");
        try (var js = QuickJs.Companion.create(Dispatchers.getDefault())) {
            js.setMemoryLimit(192L * 1024 * 1024);
            js.setMaxStackSize(1024 * 1024);
            js.setEvaluationTimeoutMillis(30_000);
            var script = Files.readString(source);
            var bytes = js.compile(script, "keeco/trusted-identity.js", false);
            if (bytes.length == 0 || bytes.length > Integer.parseInt(args[3]))
                throw new IllegalStateException("Unexpected trusted bytecode size: " + bytes.length);
            Files.createDirectories(output.getParent());
            try (var stream = new DataOutputStream(Files.newOutputStream(output))) {
                stream.writeUTF("keeco-apk-qbc-1");
                stream.writeUTF(args[2]);
                stream.writeUTF(js.getVersion());
                stream.write(sha.digest(script.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
                stream.write(sha.digest(bytes));
                stream.writeInt(bytes.length);
                stream.write(bytes);
            }
        }
    }
}
