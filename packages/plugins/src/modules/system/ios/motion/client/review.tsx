import { type Reviews, plain, timeWindow } from '../../../../system-shared/client/reviews/core';

export default {
  'steps.read': {
    permission: { title: '运动与健身' },
    describe: plain('steps.read', '读取步数', 'mobile', '步数、步行距离和爬楼层数'),
    adjust: timeWindow,
    completed: '已读取步数'
  }
} satisfies Reviews;
