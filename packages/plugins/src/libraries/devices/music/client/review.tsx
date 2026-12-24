import { type Reviews, plain } from '../../client/core';

export default {
  'music.read': {
    permission: { title: '音乐库' },
    describe: plain(
      'music.read',
      '读取音乐库',
      'mobile',
      '歌曲名称、歌手、专辑、时长、播放次数和最近播放时间'
    ),
    completed: '已读取音乐库'
  }
} satisfies Reviews;
