import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 70,
  value: {
    module: 'browser',
    roles: [{ id: 'browser.open', sessionRole: 'pageOpener' }],
    phase: 'browser'
  } satisfies SessionPolicy
};
