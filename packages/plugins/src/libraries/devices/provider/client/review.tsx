import { type Reviews, standard } from '../../client/core';

export default {
  'provider.publish': {
    describe: standard(
      'provider.publish',
      '向系统文件选择器提供只读副本，授权最长 10 分钟。Android 仅能打开一次，iOS 可多次取用。已缓存或另存的内容无法收回。'
    ),
    completed: '附件已临时提供给系统文件选择器'
  },
  'provider.list': {
    describe: standard('provider.list', '只查看本账户仍然有效的临时文件名称、大小和编号。'),
    completed: '已查询临时文件'
  },
  'provider.remove': {
    describe: standard('provider.remove', '撤回后不能再次打开，其他应用已读取的内容会保留。'),
    completed: '已撤回临时文件'
  }
} satisfies Reviews;
