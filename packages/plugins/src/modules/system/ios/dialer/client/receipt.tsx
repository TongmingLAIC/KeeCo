import { type DeviceReceipts, opened, recordCount } from '@keeco/shared/pluginUI/deviceReceipt';

export default {
  'dialer.call': opened('已交给系统拨号'),
  'dialer.history': recordCount
} satisfies DeviceReceipts;
