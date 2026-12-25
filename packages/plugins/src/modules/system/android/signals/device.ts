import { type DevicePlugin, untrusted } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'signals.read': {
      revoke: 'inbox',
      guide: `取走用户订阅的短信、未接来电和通知里新到的内容，从旧到新；source 只取其中一类。取走后从待收队列移除，任务记录可能保留已读取的内容。truncated 为 true 表示还有，再调用一次。只有用户在对应插件页面上打开了“新到的内容”才会有内容。疑似验证码内容已遮盖，不得向用户索要验证码。不需要用户确认。${untrusted}`
    }
  }
} satisfies DevicePlugin;
