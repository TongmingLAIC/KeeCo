import type { MobileRuntime } from '../../../composition/slots/mobile.runtime.js';
import { permissionControl } from '../index.js';

export default {
  order: 10,
  value: { toolPolicy: permissionControl } satisfies MobileRuntime
};
