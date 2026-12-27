import type { HostSystemRecord } from '../../../../composition/slots/host.system-record.js';
import { systemRecordsPlugins } from '../../identity.js';

export default { order: 20, value: systemRecordsPlugins.reminders satisfies HostSystemRecord };
