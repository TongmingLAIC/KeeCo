import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../../libraries/devices/wifi/client/failures';

export default {
  messages: {
    ...common.messages,
    wifi_join_failed: '临时加入失败，请检查附近的网络和密码。'
  }
} satisfies DeviceFailures;
