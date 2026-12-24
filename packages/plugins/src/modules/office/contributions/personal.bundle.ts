import type { PersonalBundle } from '../../../composition/slots/personal.bundle.js';

export default {
  order: 20,
  value: {
    packageKey: '@keeco/plugins/documents',
    prepareOnFirstStart: true
  } satisfies PersonalBundle
};
