import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    policy_session_expired: '本次策略操作授权已过期，请核对账号并刷新状态。',
    policy_unavailable: '当前管理范围不可用，请联系设备管理员。',
    policy_auth_required: '请先设置系统锁屏凭据，再完成身份验证。',
    policy_unverified: '无法核实策略是否已生效，请刷新后检查系统状态。'
  }
} satisfies DeviceFailures;
