import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, confirmed } from '../define.js';

export default {
  actions: {
    'print.pdf': {
      requiresCompletion: true,
      guide: ({ multiPrint, trackPrinting }) =>
        `只把指定的 PDF 附件交给系统打印面板。${multiPrint ? 'attachmentId 指定首项，additionalAttachmentIds 最多追加 7 个不同的非空 PDF，合计不超过 16 MiB。' : '仅一个 PDF。'}由用户选打印机和份数。completed 仅表示已提交打印作业。${trackPrinting ? '请用返回的 ref 通过 print.jobs 核对系统状态。' : ''}${confirmed}`,
      schema: ({ multiPrint }) => (multiPrint ? undefined : mobileDeviceActions['file.export'])
    }
  }
} satisfies DevicePlugin;
