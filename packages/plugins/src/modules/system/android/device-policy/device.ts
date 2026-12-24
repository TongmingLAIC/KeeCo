import { mobileDeviceValues, type MobileDeviceResult } from '@keeco/contracts/mobile-device';
import type { DevicePlugin } from '../../../../libraries/devices/define.js';
function captureFacts({ data }: Readonly<MobileDeviceResult>) {
  if (data && 'captureEnforced' in data) return { captureEnforced: data.captureEnforced };
}
export default {
  actions: {
    'devicePolicy.capture': {
      unverified: 'policy_unverified',
      audit: ({ scope, blocked }) => ({ management: scope, blocked }),
      verify(result, scope) {
        if (result.status === 'completed') {
          const actual = mobileDeviceValues['devicePolicy.capture'].parse(result.data);
          if (actual.scope !== scope?.management || actual.captureBlocked !== scope?.blocked)
            throw new Error('policy_unverified');
        }
        return captureFacts(result);
      }
    },
    'devicePolicy.status': { verify: captureFacts }
  }
} satisfies DevicePlugin;
