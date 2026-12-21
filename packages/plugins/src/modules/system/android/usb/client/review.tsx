import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'usb.read': {
    describe: standard(
      'usb.read',
      '仅查看设备类别、厂商编号和产品编号。不会读取外设内容。',
      '允许本次查询'
    ),
    completed: '已查看 USB 外设'
  }
} satisfies Reviews;
