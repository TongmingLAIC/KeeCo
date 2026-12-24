import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { job } from '../../../../../libraries/devices/client/JobReceipt';

export default {
  'print.pdf': job,
  'print.jobs': job,
  'print.cancel': job
} satisfies DeviceReceipts;
