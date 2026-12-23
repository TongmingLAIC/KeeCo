import type { MobileHost } from '../../../composition/slots/mobile.host.js';
import { computerProjection, deviceExecutionOwner } from '../identity.js';

export default {
  order: 10,
  value: {
    domain: 'computer',
    application: true,
    deviceExecution: {
      view: computerProjection,
      owner: deviceExecutionOwner,
      destination: '本机 Android 系统和指定应用信息',
      provider: 'Android',
      query: 'computer.query'
    }
  } satisfies MobileHost
};
