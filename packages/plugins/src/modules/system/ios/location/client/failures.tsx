import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../../libraries/devices/location/client/failures';

export default {
  ...common,
  messages: { ...common.messages, route_unavailable: '当前无法估算路线，请检查定位和网络后重试' },
  actions: {
    'maps.search': {
      maps_unavailable: '当前无法搜索地点，请检查网络后重试',
      route_unavailable: '当前无法搜索地点，请检查网络后重试'
    }
  }
} satisfies DeviceFailures;
