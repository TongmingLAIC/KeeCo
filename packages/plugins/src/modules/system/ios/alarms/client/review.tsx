import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'appAlarms.read': {
    permission: { title: 'KeeCo 闹钟与计时器' },
    describe: standard('appAlarms.read', '仅读取本账户在这台设备上创建的 KeeCo 闹钟与倒计时。'),
    completed: '已查询 KeeCo 闹钟与倒计时'
  },
  'appAlarm.cancel': {
    permission: { title: 'KeeCo 闹钟与计时器', confirm: '确认取消' },
    describe: standard('appAlarm.cancel', '请在手机上核对目标，只取消选中的闹钟或倒计时。'),
    completed: '已取消 KeeCo 闹钟或倒计时'
  }
} satisfies Reviews;
