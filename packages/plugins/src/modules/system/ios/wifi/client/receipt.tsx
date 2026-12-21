import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { joinResult } from './result';

export default {
  'wifiNetwork.join': ({ status, scope }) => {
    const summary = status === 'completed' ? joinResult(scope.wifiJoin) : undefined;
    if (summary) return { facts: [['系统结果', summary]] };
  }
} satisfies DeviceReceipts;
