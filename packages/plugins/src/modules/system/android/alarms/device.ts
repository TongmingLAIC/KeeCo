import { type DevicePlugin, paged, confirmed } from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/alarms/actions.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'timer.start': {
      completedAs: 'opened',
      guide:
        '将秒数和标签交给 Android 系统计时器，可能立即开始。opened 仅表示打开，计时状态请在时钟中核对。'
    },
    'alarms.read': {
      guide: `只列出 KeeCo 管理的闹钟和倒计时，读不到系统“时钟”里的闹钟。${paged}${confirmed}`
    },
    'alarm.cancel': {
      guide: `取消 KeeCo 的闹钟或倒计时。用户会在手机上核对目标。alarm_changed 表示目标已变化，需要重新核对。${confirmed}`
    }
  }
} satisfies DevicePlugin;
