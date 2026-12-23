import type { Context } from '@keeco/cordis';
import type { BusinessResource } from '../../../composition/slots/business.resource.js';
import { directoryRegistration } from '../capabilities/directory.registration.js';

declare module '../../../composition/slots/business.resource.js' {
  interface BusinessServices {
    directory: Context['directory']['service'];
  }
}

const register: BusinessResource = async (options, mount) => {
  const { ctx } = await mount(directoryRegistration(options.pool, options.permissions));
  return { tools: ctx.directory.tools, services: { directory: ctx.directory.service } };
};
export default { order: 20, value: register };
