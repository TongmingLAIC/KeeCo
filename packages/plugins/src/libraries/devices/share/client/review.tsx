import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews, attachments } from '../../client/core';

const shareText: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('分享文本');
  const result = mobileDeviceActions['share.text'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'chat',
      confirmLabel: interfaceCopy('打开分享面板'),
      message: result.data.text,
      fields: [
        { label: interfaceCopy('目标应用'), value: interfaceCopy('由你在系统分享面板中选择') }
      ],
      hint: interfaceCopy('如需保存，请在所选应用中确认。KeeCo 无法核实保存结果。')
    }
  };
};
export default {
  'file.share': {
    describe: attachments(
      'file.share',
      '转发文件',
      '1 个文件',
      '打开分享面板',
      '附件合计不超过 16 MiB。请在系统分享面板中核对文件，再选择分享对象。'
    ),
    adjust: (device) => {
      device.fields.push({
        label: interfaceCopy('分享目标'),
        value: interfaceCopy('在系统分享面板中选择')
      });
    },
    opened: '已打开系统分享面板'
  },
  'share.text': {
    describe: shareText,
    opened: '已打开系统分享面板',
    completed: '系统分享已完成，请在所选应用中核对保存结果'
  },
  'share.receive': { completed: '已接收分享内容' }
} satisfies Reviews;
