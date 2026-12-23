import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { job } from '../../../../../libraries/devices/client/JobReceipt';

export default { 'print.pdf': job } satisfies DeviceReceipts;
