import { type DeviceReceipts, recordCount } from '@keeco/shared/pluginUI/deviceReceipt';
import { job } from '../../../../../libraries/devices/client/JobReceipt';

export default { 'installer.install': job, 'installer.jobs': recordCount } satisfies DeviceReceipts;
