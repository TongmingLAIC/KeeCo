import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  actions: {
    'reminder.create': { write_unverified: '无法核实提醒事项是否已保存，请先在提醒事项中查看。' },
    'reminder.location': { write_unverified: '无法核实提醒事项是否已保存，请先在提醒事项中查看。' },
    'reminder.complete': { write_unverified: '无法核实提醒事项是否已完成，请先在提醒事项中查看。' }
  }
} satisfies DeviceFailures;
