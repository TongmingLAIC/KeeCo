import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { choice } from '../../../../../libraries/devices/calendar/client/CalendarReceipt';

export default { 'reminder.location': choice, 'reminder.create': choice } satisfies DeviceReceipts;
