import { isRecordedMeetingTool } from '@keeco/contracts/meeting-tools';
import type { RecordedResultOwner } from '@keeco/kernel-api';

export default {
  order: 3,
  value: {
    kind: 'meeting',
    owns: isRecordedMeetingTool,
    keepsFailures: true
  } satisfies RecordedResultOwner
};
