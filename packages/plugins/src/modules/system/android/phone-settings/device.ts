import { type DevicePlugin } from '../../../system-shared/device/index.js';
import shared from '../../../system-shared/device/phone-settings.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'settings.open': {
      completedAs: 'opened',
      audit: ({ key }) => ({ settingKey: key }),
      guide:
        '打开这一项设置对应的系统面板或设置页，由用户自己操作。opened 只代表页面已打开。如果返回 current，这是回到应用时的读数，不能据此判断是谁修改了设置。'
    }
  }
} satisfies DevicePlugin;
