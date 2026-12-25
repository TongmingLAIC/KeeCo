import type { WebNativeContribution } from '../../../composition/slots/web.native.js';
import type { OfficeExecutorBinding } from '../executor.js';

export interface Ports {
  officeRuntime: OfficeExecutorBinding | null;
}

export default {
  order: 100,
  value: {
    packageKey: '@keeco/plugins/documents',
    executor(lookup) {
      const runtime = lookup('officeRuntime');
      if (runtime) return { namePrefix: 'office', name: 'Office', executor: runtime.executor };
    }
  } satisfies WebNativeContribution<Ports>
};
