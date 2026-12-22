import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { saveResult } from './result';

export default {
  'wifiSetup.save': ({ status, scope }) => {
    const summary =
      status === 'completed' ? saveResult(scope.wifiSave, scope.wifiTarget) : undefined;
    if (summary) return { facts: [['系统结果', summary]] };
  }
} satisfies DeviceReceipts;
