import type { RecordedResultOwner } from '@keeco/kernel-api';

export default {
  order: 2,
  value: { kind: 'memory', owns: (tool) => tool === 'memory.read' } satisfies RecordedResultOwner
};
