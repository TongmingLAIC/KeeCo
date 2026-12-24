import {
  type Reviews,
  standard,
  playbackResult
} from '../../../../system-shared/client/reviews/core';

export default {
  'mediaSessions.read': {
    permission: { title: '媒体播放' },
    describe: standard(
      'mediaSessions.read',
      '需要通知使用权。只返回活跃播放器的应用包名和播放状态。',
      '允许本次查询'
    ),
    completed: '已查看活跃媒体会话'
  },
  'media.control': {
    permission: { title: '媒体播放', confirm: '确认控制' },
    describe: standard('media.control', '请在手机上核对播放应用与操作。'),
    outcome: playbackResult,
    opened: '已提交播放控制请求',
    completed: '已提交播放控制请求'
  }
} satisfies Reviews;
