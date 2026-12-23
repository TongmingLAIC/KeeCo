import { memoryErrorCodes } from '@keeco/contracts';
import { memoryWriteSnapshot } from '../write-snapshot.js';
import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 0,
  value: {
    module: 'memory',
    atomicWrites: ['memory.write'],
    errorCodes: { 'memory.read': memoryErrorCodes, 'memory.write': memoryErrorCodes },
    phase: 'memory',
    snapshot: {
      tool: 'memory.write',
      required: (args) => !args.entry,
      capture: memoryWriteSnapshot
    }
  } satisfies SessionPolicy
};
