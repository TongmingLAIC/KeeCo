import { type DeviceReceipts, recordCount } from '@keeco/shared/pluginUI/deviceReceipt';
import { job } from '../../../../system-shared/client/JobReceipt';

export default { 'installer.install': job, 'installer.jobs': recordCount } satisfies DeviceReceipts;
