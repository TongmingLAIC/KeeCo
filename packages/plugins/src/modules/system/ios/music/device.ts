import { playback } from '../../../../libraries/devices/playback/actions.js';
import { type DevicePlugin, confirmed } from '../../../../libraries/devices/define.js';
import shared from '../../../../libraries/devices/music/actions.js';
export default {
  ...shared,
  actions: {
    ...shared.actions,
    'music.status': {
      guide: `只检查 iOS 系统“音乐”的当前播放状态。不会返回曲目或其他应用的播放情况。${confirmed}`
    },
    'music.control': {
      ...playback,
      audit: ({ command, ref }) => ({
        command,
        ...(command === 'play' && ref ? { replaceQueue: true } : {})
      }),
      guide: `控制系统音乐播放器。play 不给 ref 时继续播放，给 ref 时播放该曲目。queue 将 ref 加到队尾。曲目标识只能来自 music.read。outcome 为 confirmed 才表示状态已核实，切歌只确认曲目已变。入队、submitted 和 opened 仅代表已提交。勿重复发送。${confirmed}`
    }
  }
} satisfies DevicePlugin;
