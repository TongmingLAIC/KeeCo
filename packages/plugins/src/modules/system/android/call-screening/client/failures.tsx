import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    screening_unavailable: '此设备无法使用来电筛选，或系统无法安全核实该号码。',
    screening_session_expired: '来电筛选授权已过期，请核对当前账号和插件状态。',
    screening_conflict: '号码已存在或规则已变更，请刷新后核对。',
    screening_limit: '最多可保存 100 条规则，请先移除不再使用的规则。'
  }
} satisfies DeviceFailures;
