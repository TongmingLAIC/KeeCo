import { playback } from '../../../../libraries/devices/playback/actions.js';
import { type DevicePlugin, untrusted } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'mediaSessions.read': {
      guide: `返回可控制的媒体会话的应用包名和播放状态。控制前须核对目标。${untrusted}`
    },
    'media.control': {
      ...playback,
      guide:
        'packageName 来自 mediaSessions.read。仅向本人确认的唯一活跃会话发送一次指令。outcome 为 confirmed 才表示播放器状态已核实，切歌只确认曲目已变。submitted 或 opened 仅代表已提交，勿重复发送。'
    }
  }
} satisfies DevicePlugin;
