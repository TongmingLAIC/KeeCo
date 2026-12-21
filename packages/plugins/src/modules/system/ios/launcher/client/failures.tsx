import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    system_search_unavailable: '这台设备无法使用系统搜索。',
    system_search_busy: '系统搜索正在更新，请稍后重新核对。',
    system_search_failed: '系统未确认更新，请重新核对入口状态。'
  }
} satisfies DeviceFailures;
