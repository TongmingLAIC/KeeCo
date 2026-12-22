package ac.cn.tlaic.keeco;

import android.os.Build;
import android.print.PrintAttributes;
import android.print.PrinterCapabilitiesInfo;
import android.print.PrinterId;
import android.print.PrinterInfo;
import android.printservice.PrintJob;
import android.printservice.PrintService;
import android.printservice.PrinterDiscoverySession;
import java.util.Collections;
import java.util.List;

/** An offline printer in the separate test APK. It neither reads spool data nor contacts hardware. */
public final class PrintFixtureService extends PrintService {
    @Override protected PrinterDiscoverySession onCreatePrinterDiscoverySession() {
        return new PrinterDiscoverySession() {
            @Override public void onStartPrinterDiscovery(List<PrinterId> priority) {
                if (!"sdk_phone64_arm64".equals(Build.PRODUCT) ||
                    !"ac.cn.tlaic.keeco.acceptance.test".equals(getPackageName())) return;
                PrinterId id = generatePrinterId("fixture");
                PrinterCapabilitiesInfo caps = new PrinterCapabilitiesInfo.Builder(id)
                    .addMediaSize(PrintAttributes.MediaSize.ISO_A4, true)
                    .addResolution(new PrintAttributes.Resolution("test", "Test", 300, 300), true)
                    .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
                    .setColorModes(PrintAttributes.COLOR_MODE_COLOR, PrintAttributes.COLOR_MODE_COLOR).build();
                addPrinters(Collections.singletonList(new PrinterInfo.Builder(id, "KeeCo Test Printer",
                    PrinterInfo.STATUS_IDLE).setCapabilities(caps).build()));
            }
            @Override public void onStopPrinterDiscovery() {}
            @Override public void onValidatePrinters(List<PrinterId> ids) {}
            @Override public void onStartPrinterStateTracking(PrinterId id) {}
            @Override public void onStopPrinterStateTracking(PrinterId id) {}
            @Override public void onDestroy() {}
        };
    }
    @Override protected void onPrintJobQueued(PrintJob job) {
        if (job.start()) job.block("Offline test printer");
    }
    @Override protected void onRequestCancelPrintJob(PrintJob job) {
        job.cancel();
    }
}
