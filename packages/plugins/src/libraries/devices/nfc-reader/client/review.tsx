import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews } from '../../client/core';

const tag: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('读取 NFC 标签');
  if (!mobileDeviceActions['nfc.read'].safeParse(input).success)
    return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('在手机上核对'),
      fields: [
        { label: interfaceCopy('可见内容'), value: interfaceCopy('一枚标签中的第一条文本或网址') }
      ],
      hint: interfaceCopy('请在手机上确认后靠近标签。不会打开网址或写入标签。')
    }
  };
};
export default { 'nfc.read': { describe: tag, completed: '已读取 NFC 标签' } } satisfies Reviews;
