import { type DevicePlugin } from '../../../../libraries/devices/define.js';
import { requestedShortcut } from './discovery.js';
export default {
  discovery: {
    kind: 'named',
    action: 'shortcut.run',
    topic: /快捷指令|\bshortcut\b/iu,
    requestedName: requestedShortcut,
    failure: 'device_shortcut_name_required'
  },
  actions: {
    'shortcut.run': {
      completedAs: 'opened',
      guide:
        '仅在用户明确要求运行某个已命名的快捷指令时使用。严禁要求用户创建或安装指令。opened 表示已打开，不代表执行成功，不要重复调用。'
    }
  }
} satisfies DevicePlugin;
