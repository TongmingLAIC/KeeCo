import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  approval: { mail_unavailable: '请先在系统邮件中配置可用账户', mail_failed: '系统邮件操作失败' }
} satisfies DeviceFailures;
