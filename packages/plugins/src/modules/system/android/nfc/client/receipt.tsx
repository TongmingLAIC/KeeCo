import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { tagResult } from './result';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export default {
  'nfcTag.write': ({ status, scope }) => {
    if (status !== 'completed') return;
    const tag = mobileDeviceValues['nfcTag.write'].safeParse(scope.tagWrite);
    if (!tag.success) return { status: copy('无法核实写入结果') };
    return {
      status: copy('已回读核实'),
      facts: [
        ['写入大小', copy('{{bytes}} 字节', { bytes: tag.data.bytes })],
        ['系统结果', tagResult(tag.data)]
      ]
    };
  }
} satisfies DeviceReceipts;
