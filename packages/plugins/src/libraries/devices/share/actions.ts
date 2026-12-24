import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { type DevicePlugin } from '../define.js';

export default {
  handoff: { action: 'share.receive', session: 'share', allowColdStart: true },
  actions: {
    'file.share': {
      completedAs: 'opened',
      guide: ({ multiShare }) =>
        multiShare
          ? 'attachmentId 指定首个已授权附件。可在 additionalAttachmentIds 中按顺序追加最多 7 个不同的已授权附件，合计不超过 16 MiB。一次打开系统分享面板，由用户选择目标，不能据此推断已发送或已送达。取消和失败不得自动重试。'
          : '将一个已授权附件交给系统分享面板。不能据此推断已发送或已送达。',
      schema: ({ multiShare }) => (multiShare ? undefined : mobileDeviceActions['file.export'])
    },
    'share.text': {
      completedAs: 'opened',
      guide:
        '将文字交给系统分享面板，由用户选择目标应用并完成分享。要记笔记可由本人选择备忘录或记事本并保存，先说明将打开分享面板。无法直接读取或改写已有笔记。即使分享完成，也不能推断已存入某个应用。取消后不得重试。'
    }
  }
} satisfies DevicePlugin;
