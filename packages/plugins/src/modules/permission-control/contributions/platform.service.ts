import type { PlatformService } from '../../../composition/slots/platform.service.js';
import {
  permissionControlPackage,
  permissionControl,
  permissionControlPlugin,
  permissionControlProjection
} from '../capabilities/permission.control.js';

export default {
  order: 0,
  value: {
    stage: 'foundation',
    role: 'approval',
    policy: permissionControl,
    patch: permissionControlPlugin.name!,
    registration: (local) => ({
      name: permissionControlPackage,
      plugin: permissionControlPlugin,
      ...(local ? { projection: permissionControlProjection } : {})
    })
  } satisfies PlatformService
};
