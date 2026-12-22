import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  approval: { alarm_changed: '闹钟或倒计时已变化，请重新核对后再取消' },
  actions: {
    'notification.schedule': { write_unverified: '无法核实通知是否已安排，请先查看定时通知。' }
  }
} satisfies DeviceFailures;
