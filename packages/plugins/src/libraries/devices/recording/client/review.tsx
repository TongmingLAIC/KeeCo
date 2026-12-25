import { type Reviews, standard } from '../../client/core';

export default {
  'audio.record': {
    permission: { title: '录音', confirm: '开始录音' },
    describe: standard(
      'audio.record',
      '录音会作为附件提供给本次任务。请先征得在场人员同意。',
      '开始录音'
    ),
    completed: '录音已添加为附件'
  },
  'screen.record': {
    describe: standard(
      'screen.record',
      '开始前请隐藏敏感信息。录制的画面会作为附件提供给本次任务。',
      '开始录屏'
    ),
    completed: '录屏已添加为附件'
  }
} satisfies Reviews;
