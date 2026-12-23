import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: { calendar_unavailable: '没有可写日历，请先在系统日历中添加或启用一个可编辑的日历。' },
  actions: {
    'event.update': { write_unverified: '无法核实日程是否已修改，请先在系统日历中查看。' },
    'event.delete': { write_unverified: '无法核实日程是否已删除，请先在系统日历中查看。' },
    'calendar.create': { handler_unavailable: '没有可打开的日历编辑器，请检查日历应用。' }
  }
} satisfies DeviceFailures;
