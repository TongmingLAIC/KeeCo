import { type Reviews, plain } from '../../../../system-shared/client/reviews/core';

export default {
  'systemNotifications.read': {
    permission: { title: '系统通知', whenPermissionMissing: ['当前请求', '已暂停'] },
    describe: plain(
      'systemNotifications.read',
      '读取系统通知',
      'mobile',
      '你选中的应用在通知栏里现有的通知，疑似验证码内容会被遮盖'
    ),
    completed: '已读取系统通知'
  }
} satisfies Reviews;
