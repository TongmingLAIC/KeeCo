import { type Reviews, plain } from '../../../../../libraries/devices/client/core';
import common from '../../../../../libraries/devices/sms/client/review';
export default {
  ...common,
  'mms.read': {
    describe: plain(
      'mms.read',
      '读取彩信',
      'chat',
      '彩信的号码、主题和文字，疑似验证码内容会被遮盖'
    ),
    completed: '已读取彩信'
  },
  'sms.read': {
    describe: plain(
      'sms.read',
      '读取短信',
      'chat',
      '短信的号码、时间和正文，疑似验证码内容会被遮盖'
    ),
    completed: '已读取短信'
  }
} satisfies Reviews;
