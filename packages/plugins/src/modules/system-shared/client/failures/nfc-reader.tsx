import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: { nfc_timeout: '读取超时，请将标签靠近手机后重试' },
  approval: {
    nfc_unavailable: '当前无法读取 NFC 标签',
    nfc_unsupported_record: '此标签没有可读取的文本或网址'
  }
} satisfies DeviceFailures;
