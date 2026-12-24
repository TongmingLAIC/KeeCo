import { type DevicePlugin, paged, confirmed, untrusted, text, summary } from '../define.js';

export default {
  actions: {
    'music.read': {
      guide: `列出手机音乐库里的歌曲：标题、歌手、专辑、时长；query 按标题、歌手或专辑匹配。${paged}${confirmed}${untrusted}`
    }
  },
  catalog({ has }) {
    return summary(
      has('music.read') &&
        text(
          '授权后搜索本机音乐库，查看曲名、歌手、专辑和时长。',
          'Search your music library for titles, artists, albums and durations with permission.'
        ),
      has('music.status') &&
        text('可核对系统“音乐”的播放状态。', 'Check the playback state of the Music app.'),
      has('music.control') &&
        text(
          '播放、暂停、切歌或加入队列前，请核对曲目。',
          'Review the track before playing, pausing, skipping or adding it to the queue.'
        )
    );
  }
} satisfies DevicePlugin;
