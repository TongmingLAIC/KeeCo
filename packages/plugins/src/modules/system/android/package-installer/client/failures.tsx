import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    installer_session_expired: '安装授权已过期，请核对当前账号并检查系统安装结果。',
    installer_unavailable: '当前设备无法打开系统安装服务。',
    installer_permission_required: '请先在系统设置中允许此来源安装应用。',
    installer_invalid_apk: '请选择完整、有效且带签名的单个 APK 文件。',
    installer_too_large: '请选择不超过 128 MiB 的 APK 文件。',
    installer_self: '请在 KeeCo 的“关于”页面检查自身更新。',
    installer_downgrade: '安装包版本低于已安装的版本。',
    installer_signature_conflict: '签名与已安装应用不一致，请核实安装包来源。',
    installer_failed: '系统未完成安装，请查看安装记录。'
  }
} satisfies DeviceFailures;
