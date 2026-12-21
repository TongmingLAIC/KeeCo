import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  actions: {
    'home.set': { write_unverified: '部分操作可能已生效，请先在“家庭”中核对设备状态。' }
  },
  bridge: {
    home_unsupported: '这个家庭设备不能由 KeeCo 操作。',
    home_unreachable: '这个家庭设备现在不在线。'
  }
} satisfies DeviceFailures;
