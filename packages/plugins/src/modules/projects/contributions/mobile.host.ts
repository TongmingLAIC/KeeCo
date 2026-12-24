import type { MobileHost } from '../../../composition/slots/mobile.host.js';

export default {
  order: 10,
  value: {
    domain: 'projects',
    application: true,
    projectStorage: true,
    entry: (name) => name.startsWith('project.')
  } satisfies MobileHost
};
