import { type DevicePlugin } from '../../../system-shared/device/index.js';
export default {
  actions: {
    'maps.lookup': {
      completedAs: 'opened',
      guide: '将搜索词交给用户选择的地图应用。无法读回搜索结果或路线。'
    }
  }
} satisfies DevicePlugin;
