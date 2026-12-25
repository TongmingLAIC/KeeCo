import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { DeviceAttachments } from '@keeco/shared/pluginUI/deviceAttachments';
import { exportSummary } from '@keeco/shared/pluginUI/fileExport';

export default {
  'file.pick': {
    kind: 'picker',
    sources: { file: {} },
    canImportCopy: (error) => error instanceof Error && error.cause === 'file_original_unavailable'
  },
  'file.export': { kind: 'save', destination: 'download' },
  'folder.fetch': {
    kind: 'reference',
    scheme: 'folder',
    isImage: (path) => !!path && /\.(png|jpe?g|gif|webp|heic|heif)$/iu.test(path)
  },
  'files.export': {
    kind: 'batch',
    destination: 'export',
    available: ({ localOwner }) => localOwner,
    validSize: (bytes) => Number.isSafeInteger(bytes) && bytes > 0,
    invalid: () => copy('请选择不同的非空附件，合计不超过 16 MiB。'),
    failed: (error) =>
      error instanceof Error && typeof error.cause === 'string'
        ? error.message
        : exportSummary('failed', undefined),
    completed: ({ status, data }, expected) => {
      if (status === 'cancelled') return { tone: 'info', message: copy('已取消导出') };
      const progress = mobileDeviceValues['files.export'].safeParse(data);
      const saved = status === 'completed' && progress.success && progress.data.total === expected;
      return {
        tone: saved ? 'success' : 'warning',
        message: exportSummary(status, data, expected)
      };
    }
  }
} satisfies DeviceAttachments;
