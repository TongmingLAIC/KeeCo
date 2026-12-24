import type { ToolCancellationPolicy } from '../../../composition/tool-approval.js';

export default {
  order: 0,
  value: {
    prefix: 'device.',
    cancelled: (meta) =>
      !!meta &&
      typeof meta === 'object' &&
      'deviceCancelled' in meta &&
      meta.deviceCancelled === true,
    deny: () => ({
      kind: 'deny',
      reason: '本次请求中这项手机操作已取消或未获批准。请勿重复申请，等待用户重新提出。',
      info: { name: 'DeviceOperationError', code: 'DEVICE_ACTION_CANCELLED' }
    })
  } satisfies ToolCancellationPolicy
};
