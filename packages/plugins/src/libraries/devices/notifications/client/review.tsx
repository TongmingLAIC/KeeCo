import { type Reviews, standard } from '../../client/core';

export default {
  'notifications.read': {
    describe: standard(
      'notifications.read',
      '仅显示本账户在这台设备上安排的待发通知，最多 100 条。',
      '允许本次查询'
    ),
    completed: '已查询待发通知'
  },
  'notification.cancel': {
    describe: standard(
      'notification.cancel',
      '请在手机上核对标题和时间。仅取消选中的一条待发通知。'
    ),
    completed: '已取消待发通知'
  }
} satisfies Reviews;
