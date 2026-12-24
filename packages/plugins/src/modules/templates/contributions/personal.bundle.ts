import type { PersonalBundle } from '../../../composition/slots/personal.bundle.js';
import { templatesPackage } from '../public.js';

export default {
  order: 21,
  value: {
    packageKey: templatesPackage,
    prepareOnStart: true
  } satisfies PersonalBundle
};
