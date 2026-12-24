import type { DeviceReceipts, ReceiptRenderer } from '@keeco/shared/pluginUI/deviceReceipt';
import { devicePresentations } from '@keeco/shared/pluginUI/devicePresentations';

export const findDeviceReceipt = devicePresentations<ReceiptRenderer>(
  import.meta.glob<DeviceReceipts>(
    '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/receipt.tsx',
    { eager: true, import: 'default' }
  )
);
