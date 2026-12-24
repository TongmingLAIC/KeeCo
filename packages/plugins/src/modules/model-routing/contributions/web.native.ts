import { modelToolContributions, type ModelToolOwners } from '../tools.js';
import type { WebNativeContribution } from '../../../composition/slots/web.native.js';

export interface Ports {
  modelToolOwners: ModelToolOwners | null;
}

export default {
  order: 60,
  value: {
    packageKey: '@keeco/plugins/model-routing',
    separateAdmission: true,
    tools: (lookup) => modelToolContributions(() => lookup('modelToolOwners'))
  } satisfies WebNativeContribution<Ports>
};
