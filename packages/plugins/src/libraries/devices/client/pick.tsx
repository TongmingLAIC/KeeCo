import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review } from './core';

export const pick: NonNullable<Review['describe']> = (tool, input) => {
  const media = tool === 'device.media.pick';
  const action = interfaceCopy(media ? '选择照片或视频' : '选择文件');
  if (!mobileDeviceActions[media ? 'media.pick' : 'file.pick'].safeParse(input).success)
    return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('打开选择器'),
      fields: [
        {
          label: interfaceCopy('可见内容'),
          value: interfaceCopy(media ? '你选择的照片或视频' : '你选择的文件')
        }
      ],
      hint: interfaceCopy(
        '每次最多选择 8 项，合计不超过 16 MiB。所选内容会作为附件提供给本次任务。'
      )
    }
  };
};
