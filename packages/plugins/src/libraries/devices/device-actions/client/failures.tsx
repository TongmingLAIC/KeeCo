import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  actions: {
    'access.minimum': { permission_denied: '未获得所申请的权限。' },
    'access.request': { permission_denied: '未获得所申请的权限。' },
    'access.select': {
      permission_denied: '系统授权已变化，请核对当前状态。',
      picker_unavailable: '无法打开系统选择器，请前往系统设置管理权限。',
      device_unavailable: '无法打开系统选择器，请前往系统设置管理权限。'
    }
  }
} satisfies DeviceFailures;
