import { type DevicePlugin, text, summary } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'usb.read': { guide: '列举当前连接的 USB 外设类别、厂商编号和产品编号。不能读取设备内容。' }
  },
  catalog({ has }) {
    return summary(
      has('usb.read') &&
        text(
          '查看已连接 USB 外设的类别、厂商编号和产品编号。',
          'View the class, vendor ID and product ID of connected USB devices.'
        ),
      has('usb.pick') &&
        text(
          '亲自选择一个 USB 外设，查看它的接口信息。',
          'Choose a USB device yourself to see its interfaces.'
        )
    );
  }
} satisfies DevicePlugin;
