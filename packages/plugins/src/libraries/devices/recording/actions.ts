import { type DevicePlugin, untrusted } from '../define.js';

export default {
  actions: {
    'audio.record': {
      media: () => /^audio\/(mp4|x-m4a|aac|wav)$/u,
      guide: `用户在前台确认后录音 1 到 60 秒。结果为音频附件。${untrusted}`
    },
    'screen.record': {
      media: () => /^video\/(mp4|quicktime|3gpp|webm)$/u,
      guide: `请用户先隐藏敏感信息，在设备上确认要录制的内容。最长 60 秒。视频只用于本次任务。${untrusted}`
    }
  }
} satisfies DevicePlugin;
