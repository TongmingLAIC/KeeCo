import { type DevicePlugin, text, summary } from '../define.js';

export default {
  actions: {
    'access.read': {
      guide:
        '列出各项系统授权现在的状态：granted 已允许，limited 部分允许，denied 已拒绝，not-determined 还没有问过，unavailable 这台手机没有。limitedTo 为 add 时只可新增，read 只可读，write 只可写，approximate 仅大致位置，images 或 videos 仅对应媒体类型。只看状态，不会弹出系统授权。授权只能由用户在手机上给出。'
    },
    'status.read': {
      guide:
        '返回电量、是否充电、低电量模式、网络类型和是否计费、发热状态、时区 timeZone、地区、机型和系统版本。不需要用户确认。'
    }
  },
  catalog({ has }) {
    return summary(
      text(
        '管理本机数据访问范围，查看最近操作的来源和结果。',
        'Manage data access on this device and review recent requests and outcomes.'
      ),
      has('status.read') && text('可查看手机状态。', 'Check phone status.')
    );
  }
} satisfies DevicePlugin;
