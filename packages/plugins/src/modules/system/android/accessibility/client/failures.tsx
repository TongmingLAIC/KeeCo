import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    magnifier_session_expired: '放大授权已过期，请核对当前账号和插件状态。',
    magnifier_unavailable: '请在系统辅助功能设置中开启 KeeCo 屏幕放大。',
    magnifier_in_use: '系统或其他服务正在放大屏幕。请先在原来的入口关闭放大。',
    magnifier_change_failed: '无法核实实际倍率，请刷新后检查。'
  }
} satisfies DeviceFailures;
