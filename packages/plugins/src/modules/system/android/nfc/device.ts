import type { DevicePlugin } from '../../../system-shared/device/index.js';
export default {
  actions: {
    'nfcTag.write': {
      verify({ data }) {
        if (data && 'verified' in data) return { tagWrite: data };
      }
    }
  }
} satisfies DevicePlugin;
