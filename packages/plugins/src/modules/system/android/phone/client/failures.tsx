import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    phone_app_unavailable: '系统电话不可用，请检查电话功能和默认应用。',
    communication_session_expired: '本次操作授权已过期，请核对当前账号和插件状态。'
  }
} satisfies DeviceFailures;
