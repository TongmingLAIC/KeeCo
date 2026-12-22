import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { choice } from '../../../../system-shared/client/CalendarReceipt';

export default { 'reminder.location': choice, 'reminder.create': choice } satisfies DeviceReceipts;
