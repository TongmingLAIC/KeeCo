import { type DevicePlugin, confirmed } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'readingList.add': {
      guide: `将指定的 HTTPS 链接添加到 Safari 阅读列表，不能读取或删除列表内容。${confirmed}`
    }
  }
} satisfies DevicePlugin;
