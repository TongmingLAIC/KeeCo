import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  bridge: { share_unavailable: '分享的内容已经不在了，请重新分享。' },
  approval: { share_failed: '系统分享失败，请检查所选应用' },
  actions: {
    'file.share': {
      handler_unavailable: '没有应用可以接收所选附件。',
      file_unavailable_or_too_large: '无法分享所选附件。请确认文件可用，合计不超过 16 MiB。',
      share_failed: '系统分享失败，请检查所选应用'
    },
    'share.receive': {
      file_unavailable_or_too_large: '无法读取所选内容。每次最多选择 8 个文件，合计不超过 16 MiB。',
      media_unavailable_or_too_large:
        '无法读取所选内容。每次最多选择 8 个文件，合计不超过 16 MiB。',
      share_unavailable: '无法接收分享，请重新分享。每次最多 8 个文件，合计不超过 16 MiB。',
      share_failed: '无法接收分享，请重新分享。每次最多 8 个文件，合计不超过 16 MiB。'
    }
  }
} satisfies DeviceFailures;
