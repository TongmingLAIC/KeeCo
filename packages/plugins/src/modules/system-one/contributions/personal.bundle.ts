import type { PersonalBundle } from '../../../composition/slots/personal.bundle.js';
import decision from './decision.provider.js';

export default {
  order: 10,
  value: {
    packageKey: decision.value.packageKey,
    activationKey: decision.value.key,
    prepareOnStart: true
  } satisfies PersonalBundle
};
