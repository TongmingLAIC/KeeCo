import { type DevicePlugin, paged, confirmed } from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/bluetooth/actions.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'bluetooth.read': { guide: `列出手机已配对的蓝牙设备的名称和类型。${paged}${confirmed}` }
  }
} satisfies DevicePlugin;
