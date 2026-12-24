import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    health_unavailable: '无法查询系统健康数据，请检查系统服务及读取权限。',
    health_too_many_records: '健康记录过多，请缩短查询时段。',
    health_timeout: '健康查询超时，请稍后重试。'
  }
} satisfies DeviceFailures;
