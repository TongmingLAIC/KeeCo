import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../../libraries/devices/sms/client/failures';

export default {
  ...common,
  bridge: { ...common.bridge, code_unavailable: '这条消息里没有找到验证码。' }
} satisfies DeviceFailures;
