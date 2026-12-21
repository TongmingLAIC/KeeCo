import type { DevicePlugin } from '../../../system-shared/device/index.js';
export default {
  actions: {
    'wifiNetwork.join': {
      verify({ data }) {
        if (data && 'result' in data) return { wifiJoin: data.result };
      }
    }
  }
} satisfies DevicePlugin;
