import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: { scan_too_large: '扫描件超过 16 MB，请减少页数' },
  approval: { scan_failed: '文档扫描失败，请重试' }
} satisfies DeviceFailures;
