import {
  type DevicePlugin,
  paged,
  confirmed,
  untrusted
} from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'home.read': {
      guide: `列出用户“家庭”里的设备：所在的家和房间、名称、类型、是否在线，能读到时还有开关状态和亮度。${paged}${confirmed}${untrusted}`
    },
    'home.set': {
      guide: `打开或关闭一个家庭设备，或调节亮度，ref 来自 home.read。手机上的确认框会显示要操作的是哪一个设备。只能开关灯、开关、插座和风扇，或调节灯的亮度；门锁、温控、传感器和无法回读的开关或亮度不支持操作，返回 home_unsupported。设备不在线时失败。write_unverified 表示可能只完成了部分操作，先核对设备实际状态，禁止自动重试。${confirmed}`
    }
  }
} satisfies DevicePlugin;
