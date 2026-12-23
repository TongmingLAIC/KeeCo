import { type DevicePlugin, untrusted } from '../define.js';

export default {
  actions: {
    'notifications.read': {
      guide: `仅查看当前账号在本机安排的 KeeCo 待发通知。最多 100 条，truncated 表示未列完。其他应用通知不在其中。${untrusted}`
    },
    'notification.cancel': {
      guide: 'ref 只取自本账号待发通知。由本人在设备上核对并取消一条，不清空通知栏。'
    }
  }
} satisfies DevicePlugin;
