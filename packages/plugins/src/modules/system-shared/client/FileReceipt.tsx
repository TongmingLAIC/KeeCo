import { mobileFileExportProgress } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { fileCount, type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';

export default {
  'file.pick': fileCount,
  'files.export': ({ scope, status, failureCode, count }) => {
    if (status !== 'completed' && failureCode !== 'file_export_incomplete') return;
    const progress = mobileFileExportProgress.safeParse({ total: scope.total, exported: count });
    if (progress.success && status === 'completed' && count === progress.data.total)
      return { status: copy('已导出 {{count}} 个附件', { count }) };
    if (progress.success && status === 'failed' && count > 0 && count < progress.data.total)
      return {
        status: copy('已确认 {{count}} / {{total}} 个', { count, total: progress.data.total })
      };
    return { status: copy('请核对保存位置') };
  }
} satisfies DeviceReceipts;
