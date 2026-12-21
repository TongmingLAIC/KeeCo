export const playbackReads = ['device.music.status', 'device.mediaSessions.read'];
export const playbackChanges = ['device.music.control', 'device.media.control'];
export const musicLibrary = 'device.music.read';
export const librarySearch =
  /(?:查询|搜索|查一下|查找|看看|查看|列出|读取|找一下).{0,22}(?:音乐库|歌曲|专辑|歌手)|\b(?:list|search|find|check|read)\b.{0,36}\b(?:music library|songs?|albums?|artists?)\b/iu;
const playerState =
  /播放状态|播放器的?(?:当前)?状态|(?:正在|在)播放中?吗|暂停了吗|是否.{0,6}(?:播放|暂停)|播放中?\s*还是\s*(?:已经?)?暂停|暂停了?\s*还是\s*(?:正在|在)?播放|正在播放的应用|哪些播放器|活跃.{0,4}会话|\b(?:playback (?:status|state)|is .{0,18}(?:playing|paused)|playing or paused|paused or playing|active media sessions)\b/iu;
export function playbackRequest(part: string, followsPlayback = false) {
  if (
    !(
      followsPlayback &&
      /^\s*(?:再|请)?(?:暂停(?:播放)?|继续播放|恢复播放|pause|resume)\s*$/iu.test(part)
    ) &&
    !/音乐|歌曲|播放器|媒体播放|切歌|下一首|上一首|\b(?:music|media player|playback|track)\b/iu.test(
      part
    )
  )
    return;
  if (playerState.test(part)) return playbackReads;
  if (
    /暂停|继续播放|恢复播放|下一首|上一首|切歌|\b(?:pause|resume|next track|previous track)\b/iu.test(
      part
    )
  )
    return ['device.mediaSessions.read', ...playbackChanges];
}

export function playbackMatches(name: string, preferred: ReadonlySet<string>, playback: boolean) {
  if (
    name === musicLibrary &&
    preferred.has('device.music.status') &&
    !preferred.has('device.music.control')
  )
    return preferred.has(name);
  if (playback && (playbackChanges.includes(name) || playbackReads.includes(name)))
    return preferred.has(name);
  return true;
}

export function playbackSearch(
  action: string,
  preferred: ReadonlySet<string>,
  playback: boolean,
  available?: (name: string) => boolean
) {
  if (playback && playerState.test(action)) {
    const status = playbackReads.find(
      (name) => preferred.has(name) && (!available || available(name))
    );
    if (status) return status.slice('device.'.length);
  }
  if (preferred.has(musicLibrary) && librarySearch.test(action)) return 'music.read';
}
