import type { DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'wifiSetup.save': {
      verify({ data }) {
        if (data && 'outcome' in data && 'target' in data)
          return { wifiSave: data.outcome, wifiTarget: data.target };
      }
    }
  }
} satisfies DevicePlugin;
