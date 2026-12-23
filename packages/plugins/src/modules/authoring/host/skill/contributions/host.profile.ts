import type { HostProfile } from '../../../../../composition/profiles/contributions.js';

export const creator = { id: 'keeco-skill-creator', name: '@keeco/skill-creator' };
export const optimizer = { id: 'keeco-skill-optimizer', name: '@keeco/skill-optimizer' };

export default {
  order: 11,
  value: {
    entries: [
      { slots: ['creator'], ...creator, contentOrder: 20 },
      { slots: ['optimizer'], ...optimizer, contentOrder: 40 }
    ],
    worker: [creator.id, optimizer.id]
  } satisfies HostProfile
};
