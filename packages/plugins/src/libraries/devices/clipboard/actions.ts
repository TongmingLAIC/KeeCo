import type { DevicePlugin } from '../define.js';
export default {
  actions: {
    'clipboard.write': {
      guide:
        '仅写入用户指定的文字，会替换本机剪贴板的现有内容。不读取原内容，取消或失败后不得自动重试。'
    }
  }
} satisfies DevicePlugin;
