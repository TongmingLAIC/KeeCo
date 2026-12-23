import { type DevicePlugin, paged } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'usage.read': {
      guide: `列出一段时间内各应用在前台的时长，从长到短，时间段最长31天。${paged}每次都由用户在手机前台确认。用户要先在系统设置里给 KeeCo 打开“使用情况访问权限”，没有打开时返回 permission_denied，只能由用户去打开。取消和失败不得自动重试。`
    }
  }
} satisfies DevicePlugin;
