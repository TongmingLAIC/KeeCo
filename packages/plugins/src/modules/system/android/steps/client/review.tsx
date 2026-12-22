import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'steps.counter': {
    permission: { title: '计步器' },
    describe: standard(
      'steps.counter',
      '返回本次开机以来的累计读数，无法据此判断今天的步数。',
      '允许本次查询'
    ),
    completed: '已读取开机累计步数'
  }
} satisfies Reviews;
