import type { DevicePlugin } from '../define.js';
export default {
  actions: {
    'browser.open': {
      guide:
        '仅打开用户指定的 HTTPS 链接。用户在本机确认后交给系统浏览器，不能读取网页内容或推断网页已加载。'
    }
  }
} satisfies DevicePlugin;
