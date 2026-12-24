import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { mail } from '../../../../../libraries/devices/client/JobReceipt';

export default { 'mail.compose': mail } satisfies DeviceReceipts;
