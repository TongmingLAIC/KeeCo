import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  approval: { invalid_media: '请选择照片或视频' },
  actions: {
    'photo.save': { write_unverified: '无法核实图片是否已保存，请先在系统相册中查看。' },
    'media.pick': {
      handler_unavailable: '没有可用的照片或视频选择器。',
      file_unavailable_or_too_large: '无法读取所选内容。每次最多选择 8 个文件，合计不超过 16 MiB。',
      media_unavailable_or_too_large: '无法读取所选内容。每次最多选择 8 个文件，合计不超过 16 MiB。'
    }
  }
} satisfies DeviceFailures;
