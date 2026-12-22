import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    carrier_unavailable: '此 iPhone 无法使用运营商信息，请检查系统资格和线路。',
    carrier_storage_unavailable: '无法安全访问本机信息，请解锁设备后重试。',
    carrier_session_expired: '运营商信息入口已失效，请核对当前账号和插件状态。'
  }
} satisfies DeviceFailures;
