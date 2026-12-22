import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    ble_battery_unavailable: '设备未提供可读取的标准电量。',
    ble_connection_failed: '无法连接这台设备，请确认它在附近且可连接。',
    ble_session_expired: '蓝牙操作授权已过期，请重新打开插件。'
  }
} satisfies DeviceFailures;
