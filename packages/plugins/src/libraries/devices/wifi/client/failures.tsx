import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    wifi_session_expired: '网络操作授权已过期，请重新打开插件。',
    wifi_unavailable: '当前系统或此版本不支持这项 Wi-Fi 操作。'
  }
} satisfies DeviceFailures;
