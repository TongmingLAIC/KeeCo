import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  approval: {
    alarm_time_unsupported: '请选择下一次出现的本地整分钟，不能指定更晚的日期、秒数或重复。'
  }
} satisfies DeviceFailures;
