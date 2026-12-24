import { type Reviews, plain, timeWindow } from '../../../../system-shared/client/reviews/core';

export default {
  'usage.read': {
    permission: { title: '应用使用情况' },
    describe: plain('usage.read', '读取应用使用情况', 'mobile', '各应用在前台的时长'),
    adjust: timeWindow,
    completed: '已读取应用使用情况'
  }
} satisfies Reviews;
