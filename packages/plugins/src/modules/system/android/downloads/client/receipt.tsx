import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { job } from '../../../../../libraries/devices/client/JobReceipt';

export default {
  'downloads.start': job,
  'downloads.cancel': job,
  'downloads.list': job
} satisfies DeviceReceipts;
