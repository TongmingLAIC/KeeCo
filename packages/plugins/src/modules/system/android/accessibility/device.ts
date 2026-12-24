import { type MobileDeviceResult } from '@keeco/contracts/mobile-device';
import type { DevicePlugin } from '../../../../libraries/devices/define.js';
function actualScale({ data }: Readonly<MobileDeviceResult>) {
  if (data && 'controlled' in data) return { actualScale: data.scale };
}
export default {
  actions: {
    'magnifier.reset': { verify: actualScale },
    'magnifier.set': { audit: ({ scale }) => ({ requestedScale: scale }), verify: actualScale },
    'magnifier.status': { verify: actualScale }
  }
} satisfies DevicePlugin;
