import { type Reviews, plain } from '../../client/core';

export default {
  'status.read': {
    describe: plain(
      'status.read',
      '读取手机状态',
      'mobile',
      '电量、网络、存储空间、时区和系统版本'
    ),
    completed: '已读取手机状态'
  },
  'access.read': {
    describe: plain('access.read', '查看系统授权状态', 'mobile', '各项系统授权是否已经允许'),
    completed: '已查看系统授权状态'
  }
} satisfies Reviews;
