import { type DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'focus.read': {
      guide: '查看用户共享的通知静音状态。focused 为 null 时无法判断，不推断专注模式名称。'
    }
  }
} satisfies DevicePlugin;
