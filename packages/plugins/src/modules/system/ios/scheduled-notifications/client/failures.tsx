import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: { schedule_expired: '指定时间已过，请重新选择' },
  actions: {
    'notification.schedule': { write_unverified: '无法核实通知是否已安排，请先查看定时通知。' }
  }
} satisfies DeviceFailures;
