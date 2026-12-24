import { type DeviceReceipts, type ReceiptFact } from '@keeco/shared/pluginUI/deviceReceipt';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export default {
  'devicePolicy.capture': ({ scope }) => {
    if (
      (scope.management !== 'work' && scope.management !== 'device') ||
      typeof scope.blocked !== 'boolean'
    )
      return;
    const facts: ReceiptFact[] = [
      ['管理范围', copy(scope.management === 'work' ? '当前工作资料' : '整台设备（所有用户）')],
      ['本次请求', copy(scope.blocked ? '限制屏幕捕获' : '撤回屏幕限制')]
    ];
    if (typeof scope.captureEnforced === 'boolean')
      facts.push(['系统生效状态', copy(scope.captureEnforced ? '已限制' : '未限制')]);
    return { facts };
  }
} satisfies DeviceReceipts;
