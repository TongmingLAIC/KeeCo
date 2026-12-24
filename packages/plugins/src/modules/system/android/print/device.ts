import { type DevicePlugin, untrusted } from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/print/actions.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'print.jobs': {
      requiresCompletion: true,
      guide: `查看本机当前账号经 KeeCo 提交的打印任务。可按 ref 查询，默认最近最多 50 项。unavailable 表示状态无法核实，不能推断已完成。${untrusted}`
    },
    'print.cancel': {
      requiresCompletion: true,
      guide:
        '用本账号已提交的打印任务 ref 请求取消，手机上由本人核对。cancel_requested 仍需通过 print.jobs 核实，不能据此声称已取消。'
    }
  }
} satisfies DevicePlugin;
