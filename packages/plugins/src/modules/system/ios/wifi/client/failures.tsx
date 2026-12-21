import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../system-shared/client/failures/wifi';

export default {
  messages: {
    ...common.messages,
    wifi_join_failed: '临时加入失败，请检查附近的网络和密码。'
  }
} satisfies DeviceFailures;
