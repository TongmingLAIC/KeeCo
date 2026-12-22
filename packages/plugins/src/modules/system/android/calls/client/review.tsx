import { type Reviews, plain, timeWindow } from '../../../../system-shared/client/reviews/core';

export default {
  'calls.read': {
    permission: { title: '通话记录' },
    describe: plain('calls.read', '读取通话记录', 'mobile', '通话的号码、姓名、时间和时长'),
    adjust: timeWindow,
    completed: '已读取通话记录'
  }
} satisfies Reviews;
