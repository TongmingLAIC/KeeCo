import { type DevicePlugin, untrusted } from '../define.js';

export default {
  actions: {
    'speech.speak': {
      guide: '将指定文字在手机上朗读。language 为可选语言标签。不可推断用户已听到。'
    },
    'speech.recognize': {
      guide: `由本人在前台说话，language 为可选语言标签。只取回识别文本。${untrusted}`
    }
  }
} satisfies DevicePlugin;
