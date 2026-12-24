import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews } from '../../../../system-shared/client/reviews/core';

const readingList: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('添加到 Safari 阅读列表');
  const result = mobileDeviceActions['readingList.add'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('确认添加'),
      fields: [
        ...(result.data.title ? [{ label: interfaceCopy('标题'), value: result.data.title }] : []),
        { label: interfaceCopy('网址'), value: result.data.url }
      ],
      hint: interfaceCopy('确认后，链接将直接加入 Safari 阅读列表。')
    }
  };
};
export default {
  'readingList.add': { describe: readingList, completed: '已添加到 Safari 阅读列表' }
} satisfies Reviews;
