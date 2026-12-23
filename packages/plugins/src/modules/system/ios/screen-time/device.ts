import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import type { DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'screenTime.configure': {
      expect(input) {
        const { minutes } = mobileDeviceActions['screenTime.configure'].parse(input);
        return ({ status, data }) => {
          if (status === 'completed' && (!data || !('minutes' in data) || data.minutes !== minutes))
            throw new Error('device_threshold_changed');
        };
      }
    }
  }
} satisfies DevicePlugin;
