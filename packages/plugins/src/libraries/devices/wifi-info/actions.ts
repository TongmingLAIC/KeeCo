import { type DevicePlugin, confirmed } from '../define.js';

export default {
  actions: {
    'wifi.read': {
      guide: `检查 Wi-Fi 状态和系统允许读取的网络名称。没有 name 表示名称不可见。iOS 只使用已有授权。${confirmed}`
    }
  }
} satisfies DevicePlugin;
