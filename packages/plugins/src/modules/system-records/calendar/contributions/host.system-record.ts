import type { HostSystemRecord } from '../../../../composition/slots/host.system-record.js';
import { systemRecordsPlugins } from '../../identity.js';

export default { order: 10, value: systemRecordsPlugins.calendar satisfies HostSystemRecord };
