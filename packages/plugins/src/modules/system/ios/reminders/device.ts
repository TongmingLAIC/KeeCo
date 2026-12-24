import {
  type DevicePlugin,
  paged,
  confirmed,
  untrusted
} from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'reminder.location': {
      guide: `在系统提醒事项中新建地点提醒。默认使用系统默认清单，需要选择清单时传 chooseOnDevice=true，由本人在手机上选择。核对真实地点与坐标，enter 表示到达，leave 表示离开。系统负责触发。不要把写入成功当作已经触发。write_unverified 时先核对提醒事项，禁止重复添加。${confirmed}`
    },
    'reminder.complete': {
      guide: `把一条提醒事项标为已完成，ref 来自 reminders.read。write_unverified 时先查询完成状态，禁止重复提交。${confirmed}`
    },
    'reminders.read': {
      guide: `列出系统“提醒事项”里的条目，默认只列未完成的，completed 为 true 时列已完成的。${paged}${confirmed}${untrusted}`
    },
    'reminder.create': {
      guide: `在系统“提醒事项”的默认清单新建一条。可用 dueAt 指定提醒时间。指定清单或要求重复时传 chooseOnDevice=true，由本人在 iPhone 上选择清单。定时提醒可选每天共 7 次或每周共 4 次。不能从结果推断选项。结果里的 ref 是这条提醒的标识。write_unverified 时先核对提醒事项，禁止重复添加。${confirmed}`
    }
  }
} satisfies DevicePlugin;
