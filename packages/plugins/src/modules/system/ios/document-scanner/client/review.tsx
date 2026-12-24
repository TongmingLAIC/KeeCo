import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews } from '../../../../system-shared/client/reviews/core';

const scan: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('扫描文档');
  const result = mobileDeviceActions['document.scan'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const pdf = result.data.format === 'pdf';
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('打开扫描仪'),
      fields: [
        {
          label: interfaceCopy('输出格式'),
          value: interfaceCopy(pdf ? 'PDF 附件' : '识别出的文字')
        }
      ],
      hint: interfaceCopy(
        pdf
          ? '用相机扫描后，将你确认的页面作为 PDF 附件提供给本次任务。'
          : '用相机扫描并在本机识别文字，最多将 16,000 个字符提供给本次任务。'
      )
    }
  };
};
export default { 'document.scan': { describe: scan, completed: '已扫描文档' } } satisfies Reviews;
