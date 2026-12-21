import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    nfc_session_expired: '标签操作授权已失效。若已确认写入，请先读取标签核对结果。',
    nfc_off: '请先在系统设置中开启 NFC。',
    nfc_not_writable: '需要可写的 NDEF 标签。此操作不会格式化或解锁标签。',
    nfc_capacity: '标签容量不足，请缩短内容或更换标签。',
    nfc_changed: '标签或原有内容已变化，请重新检测并核对。',
    nfc_write_failed: '写入未完成，请先读取标签核对内容。',
    nfc_unverified: '无法核实写入结果，请先读取原标签，避免重复写入。'
  },
  actions: {
    'nfcTag.write': {
      nfc_unavailable: '此设备无法使用 NFC 标签写入。',
      nfc_timeout: '检测超时，请保持标签贴近手机。',
      device_operation_failed: '无法核实写入结果，请先读取原标签，避免重复写入。'
    },
    'nfcTag.status': {
      nfc_unavailable: '此设备无法使用 NFC 标签写入。',
      nfc_timeout: '检测超时，请保持标签贴近手机。'
    }
  }
} satisfies DeviceFailures;
