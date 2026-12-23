import {
  type DevicePlugin,
  confirmed,
  untrusted,
  bounded
} from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/location/actions.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'maps.search': {
      guide: `将地名或地址交给苹果地图查找，返回至多五个候选的名称、地址和坐标。地点不明确时由用户选择，不要猜坐标。查询不会启动导航。${confirmed}${untrusted}`
    },
    'maps.route': {
      guide: `从当前位置估算驾车 drive 或步行 walk 路线，只返回预计秒数与米数。仅使用可信的目的地坐标，地点有歧义时先核对。${bounded('位置', '默认起点为大致位置，结果仅供估算')}${confirmed}`
    }
  }
} satisfies DevicePlugin;
