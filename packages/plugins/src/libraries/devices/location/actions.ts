import { type DevicePlugin, confirmed, bounded, text, summary } from '../define.js';

export default {
  actions: {
    'maps.open': {
      guide: `将核对后的目的地经纬度交给可用的地图应用。opened 只代表打开地图，不能推断已开始导航或采用了指定出行方式。${confirmed}`
    },
    'location.read': {
      guide: `返回当前位置的经纬度、精度和地名。以 accuracyMeters 为准。${bounded('位置', '默认只给大致位置，约精确到1公里')}${confirmed}`
    }
  },
  catalog({ has }) {
    return summary(
      has('location.read') &&
        text(
          '授权后查看当前位置和地名，可限制为大致位置。',
          'Allow access to your current location and place name, with an option for approximate location.'
        ),
      has('maps.open') && text('可将目的地交给地图应用。', 'Open a destination in Maps.'),
      has('maps.search') &&
        has('maps.route') &&
        text('可查找地点和估算路线。', 'Search for places and estimate routes.')
    );
  }
} satisfies DevicePlugin;
