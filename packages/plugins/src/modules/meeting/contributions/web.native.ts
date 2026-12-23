import type { WebNativeContribution } from '../../../composition/slots/web.native.js';
import type { SessionRecordBindings } from '../../../composition/slots/session.records.js';
export interface Ports {
  meetingOwners: SessionRecordBindings | null;
}
export default {
  order: 50,
  value: {
    packageKey: '@keeco/plugins/meeting',
    tools: (lookup) => lookup('meetingOwners')?.tools ?? []
  } satisfies WebNativeContribution<Ports>
};
