import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../system-shared/client/failures/sms';

export default {
  ...common,
  bridge: { ...common.bridge, code_unavailable: '这条消息里没有找到验证码。' }
} satisfies DeviceFailures;
