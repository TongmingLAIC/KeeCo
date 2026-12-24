import type { HostProfile } from '../../../../../composition/profiles/contributions.js';

export const benchmark = { id: 'keeco-bench-skillsbench', name: '@keeco/bench-skillsbench' };

export default {
  order: 10,
  value: {
    entries: [{ slots: ['evaluation.benchmark'], ...benchmark, contentOrder: 50 }],
    worker: [benchmark.id]
  } satisfies HostProfile
};
