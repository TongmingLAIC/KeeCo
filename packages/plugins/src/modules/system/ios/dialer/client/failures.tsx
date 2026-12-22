import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    dialer_unavailable: '此 iPhone 无法使用蜂窝拨号，请核对默认应用和系统资格。',
    dialer_session_expired: '拨号授权已过期，请核对当前账号和插件状态。',
    dialer_line_unavailable: '所选线路已不可用，请刷新并重新选择。',
    dialer_history_unavailable: '系统未提供通话记录，请核对默认拨号应用。',
    dialer_call_failed: '系统未能发起通话，请检查线路和号码。'
  }
} satisfies DeviceFailures;
