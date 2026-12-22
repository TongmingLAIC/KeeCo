import { type DevicePlugin, paged, confirmed } from '../../../system-shared/device/index.js';
import shared from '../../../system-shared/device/bluetooth.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'bluetooth.read': { guide: `列出手机已配对的蓝牙设备的名称和类型。${paged}${confirmed}` }
  }
} satisfies DevicePlugin;
