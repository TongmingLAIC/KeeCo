import { type DevicePlugin, text, summary } from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/mail/actions.js';
export default {
  ...shared,
  catalog({ singleAttachment }) {
    if (!singleAttachment) return;
    return summary(
      text(
        '本机目前一次最多添加 1 个附件，由你在邮件中核对并发送。升级到支持多附件的版本后，一次最多 8 个，合计不超过 16 MiB。',
        'Review and send an email with up to 1 attachment on this device. After updating to a version with multiple attachment support, you can include up to 8 files totaling up to 16 MiB.'
      )
    );
  },
  attachments: 'multiMail'
} satisfies DevicePlugin;
