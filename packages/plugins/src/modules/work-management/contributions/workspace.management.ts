import type { ManagementProvider } from '../../../composition/slots/workspace.management.js';
import { WorkManagement } from '../service.js';
import { SqlWorkManagementReader } from '../reader.js';

const provider: ManagementProvider = {
  create({ services, ...options }) {
    return new WorkManagement({
      ...options,
      ...(services
        ? { services: { ...services, reader: new SqlWorkManagementReader(services.engine) } }
        : {})
    });
  }
};
export default { order: 0, value: provider };
