import { type DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'steps.counter': { guide: '只读取设备计步传感器自本次开机以来的累计数，不是当天步数。' }
  }
} satisfies DevicePlugin;
