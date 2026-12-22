import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import { exportSummary } from '@keeco/shared/pluginUI/fileExport';

export default {
  messages: { folder_session_expired: '本次文件夹访问已失效，请核对当前账号和文件插件状态。' },
  bridge: { folder_unavailable: '这个文件夹已经不能访问，请重新选择。' },
  actions: {
    'files.export': {
      file_unavailable_or_too_large: '请选择可用的非空附件，合计不超过 16 MiB。',
      file_export_failed: '未能导出附件，请检查保存位置和可用空间。',
      file_export_incomplete: (detail) =>
        exportSummary(
          'failed',
          detail?.data,
          detail
            ? Array.isArray(detail.input.additionalAttachmentIds)
              ? detail.input.additionalAttachmentIds.length + 1
              : 0
            : undefined
        )
    },
    'file.pick': {
      file_unavailable_or_too_large: '无法读取所选内容。每次最多选择 8 个文件，合计不超过 16 MiB。',
      media_unavailable_or_too_large: '无法读取所选内容。每次最多选择 8 个文件，合计不超过 16 MiB。'
    }
  }
} satisfies DeviceFailures;
