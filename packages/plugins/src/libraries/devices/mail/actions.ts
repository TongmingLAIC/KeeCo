import { mobileSingleMail } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, confirmed } from '../define.js';

export default {
  actions: {
    'mail.compose': {
      guide: ({ multiMail }) =>
        `将单一收件人、主题、纯文本正文与可选的已授权附件交给系统邮件编辑器。${multiMail ? 'attachmentId 指定首项，additionalAttachmentIds 最多追加 7 个不同的非空附件，合计不超过 16 MiB。' : '最多一个附件。'}由用户手动发送。draft_saved 表示只存了草稿，opened 表示已交给邮件，不能证明送达。${confirmed}`,
      schema: ({ multiMail }) => (multiMail ? undefined : mobileSingleMail)
    }
  }
} satisfies DevicePlugin;
