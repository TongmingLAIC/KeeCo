import type { Reviews } from '../../../../system-shared/client/reviews/core';
import common, { changeSetting } from '../../../../system-shared/client/reviews/phone-settings';
export default {
  ...common,
  'settings.open': {
    describe: changeSetting,
    opened: '已打开系统设置页',
    completed: '已打开系统设置页'
  }
} satisfies Reviews;
