import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { mail } from '../../../../system-shared/client/JobReceipt';

export default { 'mail.compose': mail } satisfies DeviceReceipts;
