import { type Reviews, standard } from '../../client/core';

export default {
  'speech.speak': {
    describe: standard(
      'speech.speak',
      '文字会通过手机的音频输出朗读，附近的人可能听见。',
      '朗读文字'
    ),
    completed: '已朗读文字'
  },
  'speech.recognize': {
    permission: { title: '语音识别', confirm: '开始识别' },
    describe: standard(
      'speech.recognize',
      '识别的文字会交给本次任务。系统语音服务可能联网。',
      '开始识别'
    ),
    completed: '语音已转为文字'
  }
} satisfies Reviews;
