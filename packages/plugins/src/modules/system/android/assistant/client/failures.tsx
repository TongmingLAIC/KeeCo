import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    assistant_unavailable: '此设备暂时无法使用系统助手。',
    assistant_session_expired: '助手授权已失效，请核对当前账户和插件状态。'
  }
} satisfies DeviceFailures;
