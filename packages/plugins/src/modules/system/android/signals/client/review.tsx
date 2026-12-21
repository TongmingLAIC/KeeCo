import { type Reviews, plain } from '../../../../system-shared/client/reviews/core';

export default {
  'signals.read': {
    describe: plain(
      'signals.read',
      '读取新到的短信、来电和通知',
      'chat',
      '你订阅的短信、未接来电和通知里新到的内容，疑似验证码内容会被遮盖'
    ),
    completed: '已读取新到的内容'
  }
} satisfies Reviews;
