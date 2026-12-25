import type { DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'wifiNetwork.join': {
      verify({ data }) {
        if (data && 'result' in data) return { wifiJoin: data.result };
      }
    }
  }
} satisfies DevicePlugin;
