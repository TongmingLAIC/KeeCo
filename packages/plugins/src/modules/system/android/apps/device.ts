import { type DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'app.open': {
      completedAs: 'opened',
      guide: '仅按指定包名请求打开用户确认的应用主页，不读取该应用内的内容。'
    }
  }
} satisfies DevicePlugin;
