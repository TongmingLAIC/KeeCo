import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../../libraries/devices/device-actions/client/failures';

export default {
  ...common,
  actions: { ...common.actions, 'access.expand': { permission_denied: '未获得所申请的权限。' } }
} satisfies DeviceFailures;
