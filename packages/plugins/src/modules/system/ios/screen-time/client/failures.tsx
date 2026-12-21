import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    screen_time_unavailable: '屏幕使用时间不可用，请检查系统设置和授权。',
    screen_time_session_expired: '提醒授权已失效，请核对当前账户和插件状态。',
    screen_time_selection_empty: '请至少选择一个应用、类别或网站。',
    screen_time_monitor_failed: '无法设置每日使用提醒，请核对系统状态后重试。'
  }
} satisfies DeviceFailures;
