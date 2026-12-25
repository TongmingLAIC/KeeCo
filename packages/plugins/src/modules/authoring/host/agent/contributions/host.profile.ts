import type { HostProfile } from '../../../../../composition/profiles/contributions.js';

export const creator = { id: 'keeco-agent-creator', name: '@keeco/agent-creator' };
export const optimizer = { id: 'keeco-agent-optimizer', name: '@keeco/agent-optimizer' };

export default {
  order: 12,
  value: {
    entries: [
      { slots: ['creator'], ...creator, contentOrder: 10 },
      { slots: ['optimizer'], ...optimizer, contentOrder: 30 }
    ],
    worker: [creator.id, optimizer.id]
  } satisfies HostProfile
};
