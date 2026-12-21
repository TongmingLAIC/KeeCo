import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { job } from '../../../../system-shared/client/JobReceipt';

export default {
  'print.pdf': job,
  'print.jobs': job,
  'print.cancel': job
} satisfies DeviceReceipts;
