import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, untrusted } from '../define.js';

export default {
  actions: {
    'camera.capture': {
      media: (input) =>
        mobileDeviceActions['camera.capture'].parse(input).kind === 'video'
          ? /^video\/(mp4|quicktime|3gpp|webm)$/u
          : /^image\/jpeg$/u,
      guide: `由用户在前台拍照或录像，kind 默认 photo。只返回本次确认的附件，单个文件上限 16 MiB。取消后不得自动重试。${untrusted}`
    }
  }
} satisfies DevicePlugin;
