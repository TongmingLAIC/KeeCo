import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import type { DevicePlugin } from '../../../../libraries/devices/define.js';

export default {
  actions: {
    'systemSearch.set': {
      audit: ({ enabled }) => ({ enabled }),
      verify(result, scope) {
        if (
          result.status === 'completed' &&
          mobileDeviceValues['systemSearch.set'].parse(result.data).enabled !== scope?.enabled
        )
          throw new Error('device_invalid_result');
      }
    }
  },
  handoff: { action: 'systemSearch.set', session: 'systemSearch' }
} satisfies DevicePlugin;
