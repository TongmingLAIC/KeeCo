import {
  type DevicePlugin,
  paged,
  confirmed,
  untrusted,
  bounded
} from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'calls.read': {
      revoke: 'calls',
      guide: `列出通话记录，从新到旧，含号码、通讯录里的姓名、时间、时长和方向。${bounded('通话记录', '默认是最近30天')}${paged}${confirmed}${untrusted}`
    }
  }
} satisfies DevicePlugin;
