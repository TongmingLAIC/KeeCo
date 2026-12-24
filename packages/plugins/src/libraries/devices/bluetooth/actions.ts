import { type DevicePlugin, confirmed, untrusted, text, summary } from '../define.js';

export default {
  actions: {
    'bluetooth.pick': {
      guide: `在前台查找附近低功耗蓝牙设备，仅返回用户点选的一个名称和信号强度。不能据此判断已配对、准确距离或操作硬件。${confirmed}${untrusted}`
    }
  },
  catalog({ has }) {
    return summary(
      has('bluetooth.pick') &&
        text(
          '在前台选择附近的一台低功耗蓝牙设备，查看名称和信号强度。',
          'Select a nearby Bluetooth LE device to see its name and signal strength.'
        ),
      has('bluetooth.read') &&
        text(
          '授权后可查看已配对设备的名称和类型。',
          'Allow access to view paired device names and types.'
        )
    );
  }
} satisfies DevicePlugin;
