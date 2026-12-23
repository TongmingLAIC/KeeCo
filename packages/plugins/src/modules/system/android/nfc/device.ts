import type { DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'nfcTag.write': {
      verify({ data }) {
        if (data && 'verified' in data) return { tagWrite: data };
      }
    }
  }
} satisfies DevicePlugin;
