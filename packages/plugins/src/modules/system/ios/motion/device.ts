import { type DevicePlugin, confirmed } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'steps.read': {
      guide: `读取一段时间内的步数、步行距离和爬楼层数，时间段最长7天，手机只保留最近7天。${confirmed}`
    }
  }
} satisfies DevicePlugin;
