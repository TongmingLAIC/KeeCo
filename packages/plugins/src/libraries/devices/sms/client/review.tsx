import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews, maskNumber } from '../../client/core';

const compose: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('打开系统短信');
  const result = mobileDeviceActions['sms.compose'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'chat',
      confirmLabel: action,
      message: result.data.body,
      fields: result.data.recipients.map((number) => ({
        label: interfaceCopy('收件人'),
        value: number,
        masked: maskNumber(number)
      })),
      hint: interfaceCopy('短信需手动发送。')
    }
  };
};
export default {
  'sms.compose': {
    permission: {
      title: '短信',
      confirm: '打开短信应用',
      messageLabel: '短信正文',
      detail: ['发送方式', '手动发送']
    },
    describe: compose,
    opened: '已交给短信应用，无法确认送达'
  }
} satisfies Reviews;
