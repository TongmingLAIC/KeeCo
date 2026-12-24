import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../../libraries/devices/wifi/client/failures';

export default {
  messages: {
    ...common.messages,
    wifi_save_failed: '系统未能保存网络，请检查网络名称和密码。',
    wifi_unverified: '无法核实网络保存结果，请在系统设置中确认。'
  }
} satisfies DeviceFailures;
