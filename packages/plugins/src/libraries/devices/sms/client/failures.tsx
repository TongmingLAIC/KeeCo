import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  bridge: { sms_unavailable: '此设备无法发送短信。' },
  approval: { sms_unavailable: '此设备目前无法发送短信', sms_failed: '系统短信发送失败' },
  actions: { 'sms.compose': { handler_unavailable: '没有可用的短信应用，请检查默认短信应用。' } }
} satisfies DeviceFailures;
