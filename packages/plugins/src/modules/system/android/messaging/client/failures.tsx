import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    message_app_unavailable: '系统短信不可用，请检查短信功能和默认应用。',
    communication_session_expired: '本次操作授权已过期，请核对当前账号和插件状态。'
  }
} satisfies DeviceFailures;
