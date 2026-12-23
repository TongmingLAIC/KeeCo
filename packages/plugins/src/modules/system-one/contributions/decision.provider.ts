import type { DecisionProvider } from '../../../composition/slots/decision.provider.js';
import { systemOneProjection, systemOneRegistration } from '../index.js';

export default {
  order: 0,
  value: {
    packageKey: '@keeco/plugins/system-one',
    key: systemOneProjection.key,
    registration: systemOneRegistration
  } satisfies DecisionProvider
};
