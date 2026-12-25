import type { RecordedResultOwner } from '@keeco/kernel-api';

export default {
  order: 0,
  value: {
    kind: 'data',
    owns: (tool) => tool.startsWith('data.'),
    // An installed application may export one of its operations under its own name.
    mayOwn: (tool) => tool.startsWith('app.')
  } satisfies RecordedResultOwner
};
