import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  recordCount,
  type DeviceReceipts,
  type ReceiptRenderer
} from '@keeco/shared/pluginUI/deviceReceipt';

export const choice: ReceiptRenderer = ({ scope, platform }) =>
  scope.chooseOnDevice === true
    ? {
        facts: [
          ['选择方式', copy(platform === 'android' ? '在手机上选择日历' : '在 iPhone 上选择')]
        ]
      }
    : undefined;

export default {
  'calendar.list': recordCount,
  'calendar.create': ({ status }) =>
    status === 'opened'
      ? { status: copy('已交给日历应用，请在日历中核对') }
      : status === 'completed'
        ? { status: copy('日程已保存') }
        : undefined,
  'event.create': choice
} satisfies DeviceReceipts;
