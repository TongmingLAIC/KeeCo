import { type DevicePlugin, text, summary } from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/print/actions.js';
export default {
  ...shared,
  catalog({ singleAttachment }) {
    if (!singleAttachment) return;
    return summary(
      text(
        '本机目前一次只能提交 1 份 PDF。升级到支持批量打印的版本后，一次最多 8 份，合计不超过 16 MiB。提交后无法确认是否出纸。',
        'AirPrint currently accepts 1 PDF at a time on this device. After updating to a version with batch printing, you can submit up to 8 PDFs totaling up to 16 MiB. KeeCo cannot verify physical output.'
      )
    );
  },
  attachments: 'multiPrint'
} satisfies DevicePlugin;
