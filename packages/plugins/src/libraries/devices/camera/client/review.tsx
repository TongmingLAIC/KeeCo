import { type Reviews, standard } from '../../client/core';

export default {
  'camera.capture': {
    permission: { title: '相机', confirm: '打开相机' },
    describe: standard(
      'camera.capture',
      '请在手机上拍摄并确认。媒体文件会作为附件加入本次任务。',
      '打开相机'
    ),
    completed: '拍摄内容已添加为附件'
  }
} satisfies Reviews;
