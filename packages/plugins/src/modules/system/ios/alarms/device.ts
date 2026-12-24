import { type DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'appAlarms.read': {
      guide:
        '查看当前账号由 AlarmKit 管理的闹钟和倒计时，最多 100 条。无法查看系统时钟中的其他闹钟。'
    },
    'appAlarm.cancel': { guide: '确认后取消一个 KeeCo 闹钟或倒计时。ref 只取自 appAlarms.read。' }
  }
} satisfies DevicePlugin;
