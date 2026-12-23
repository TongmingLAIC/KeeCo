import { type DevicePlugin, confirmed, untrusted } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'text.translate': {
      audit: ({ source, target }) => ({ source, target }),
      guide: `使用系统翻译指定文字。source 和 target 用语言标签（如 en、zh-Hans）。语言包由用户决定是否下载。${confirmed}${untrusted}`
    }
  }
} satisfies DevicePlugin;
