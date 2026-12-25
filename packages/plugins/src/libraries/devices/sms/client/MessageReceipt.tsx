import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';

export default {
  'sms.compose': ({ status, platform }) =>
    status === 'opened'
      ? {
          status: copy(
            platform === 'ios' ? '已提交给系统，无法确认送达' : '已交给短信应用，无法确认送达'
          )
        }
      : undefined
} satisfies DeviceReceipts;
