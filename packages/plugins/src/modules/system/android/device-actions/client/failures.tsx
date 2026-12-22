import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../system-shared/client/failures/device-actions';

export default {
  ...common,
  actions: { ...common.actions, 'access.expand': { permission_denied: '未获得所申请的权限。' } }
} satisfies DeviceFailures;
