import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'focus.read': {
    permission: { title: '专注状态' },
    describe: standard(
      'focus.read',
      '仅查看是否已静音通知。未共享状态时结果为未知。',
      '允许本次查询'
    ),
    completed: '已查看专注状态'
  }
} satisfies Reviews;
