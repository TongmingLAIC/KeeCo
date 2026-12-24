import type { PlatformService } from '../../../composition/slots/platform.service.js';
import templates, { templatesPackage, templatesProjection } from '../entry.js';

export default {
  order: 10,
  value: {
    stage: 'ready',
    registration: (local) => ({
      name: templatesPackage,
      plugin: templates,
      ...(local ? { projection: templatesProjection } : {})
    })
  } satisfies PlatformService
};
