import type { ResourceFactory } from '../../../composition/slots/resource.provider.js';
import { calendarInstallation } from '../capabilities/calendar.installation.js';

const create: ResourceFactory = (scope) => {
  const provider = calendarInstallation(scope);
  return { services: provider.services, installation: provider };
};
export default { order: 40, value: create };
