import type { ResourcePolicy } from '../../../composition/resource-policy.js';
export default {
  order: 0,
  value: {
    module: 'agenda',
    operations: { readAgenda: 'agenda.events.read' } as const
  } satisfies ResourcePolicy
};
