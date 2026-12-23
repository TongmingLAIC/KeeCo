import type { PlatformService } from '../../../composition/slots/platform.service.js';
import panel, { monitorPackage, monitorProjection } from '../entry.js';

export default {
  order: 0,
  value: {
    stage: 'ready',
    registration: (local) => ({
      name: monitorPackage,
      plugin: panel,
      ...(local ? { projection: monitorProjection } : {})
    })
  } satisfies PlatformService
};
