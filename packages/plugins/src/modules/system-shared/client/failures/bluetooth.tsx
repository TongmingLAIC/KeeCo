import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    bluetooth_scan_failed: '蓝牙扫描未能完成，请稍后重试。',
    bluetooth_no_devices: '未找到可选设备，请检查蓝牙和设备状态。',
    bluetooth_off: '请先打开蓝牙',
    bluetooth_unavailable: '当前无法使用蓝牙'
  }
} satisfies DeviceFailures;
