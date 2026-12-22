import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  approval: {
    translation_too_long: '译文过长，请缩短原文后重试',
    translation_unavailable: '当前无法翻译，请检查语言包和语言组合'
  }
} satisfies DeviceFailures;
