import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews } from '../../../../system-shared/client/reviews/core';

const translation: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('翻译文字');
  const result = mobileDeviceActions['text.translate'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'chat',
      confirmLabel: interfaceCopy('开始翻译'),
      fields: [
        { label: interfaceCopy('源语言'), value: result.data.source },
        { label: interfaceCopy('目标语言'), value: result.data.target },
        { label: interfaceCopy('原文'), value: result.data.text }
      ],
      hint: interfaceCopy('使用系统翻译，将译文提供给本次任务。首次使用可能需要下载语言包。')
    }
  };
};
export default {
  'text.translate': { describe: translation, completed: '已完成翻译' }
} satisfies Reviews;
