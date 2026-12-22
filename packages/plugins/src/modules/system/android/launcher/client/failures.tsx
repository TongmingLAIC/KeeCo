import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    launcher_unavailable: '无法核对主屏幕入口，请在系统桌面查看。',
    tile_unavailable: '当前系统不支持添加快捷设置磁贴'
  }
} satisfies DeviceFailures;
