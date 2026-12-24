import type { DevicePlugin } from '../define.js';
export default {
  actions: {
    'phone.dial': {
      guide:
        '在系统拨号界面填入用户指定的号码，由本人决定是否拨打。打开拨号界面不代表已经拨出或接通。'
    }
  }
} satisfies DevicePlugin;
