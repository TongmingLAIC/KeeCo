import type { Reviews } from '../../../../../libraries/devices/client/core';
import common, {
  changeSetting
} from '../../../../../libraries/devices/phone-settings/client/review';
export default {
  ...common,
  'settings.open': {
    describe: changeSetting,
    opened: '已打开系统设置页',
    completed: '已打开系统设置页'
  }
} satisfies Reviews;
