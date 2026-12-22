import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export default {
  'systemSearch.set': ({ status, scope }) => ({
    status: status === 'completed' ? copy('系统已接受请求') : undefined,
    facts:
      typeof scope.enabled === 'boolean'
        ? [['本次请求', copy(scope.enabled ? '添加 7 个公开入口' : '移除搜索入口')]]
        : []
  })
} satisfies DeviceReceipts;
