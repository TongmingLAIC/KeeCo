import { mobileDeviceValues, matchesPlaybackCommand } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const states = {
  playing: '正在播放',
  paused: '已暂停',
  stopped: '播放已停止',
  other: '其他播放状态',
  unknown: '无法核实播放状态'
};
const commands = {
  play: '播放',
  pause: '暂停',
  next: '下一首',
  previous: '上一首',
  queue: '加入播放队列末尾'
};

export function playbackReview(command: unknown, data: unknown) {
  if (typeof command !== 'string' || !Object.hasOwn(commands, command)) return;
  const result = mobileDeviceValues['music.control'].safeParse(data);
  if (!result.success || !matchesPlaybackCommand(command, result.data)) return;
  return {
    command: copy(commands[command as keyof typeof commands]),
    status: copy(states[result.data.state]),
    summary: playbackOutcome(result.data)
  };
}

export function playbackOutcome(data: unknown) {
  const result = mobileDeviceValues['music.control'].safeParse(data);
  if (!result.success || result.data.outcome === 'submitted')
    return copy('已提交播放控制请求，未核实结果');
  if (result.data.trackChanged) return copy('已核实曲目发生变化');
  return copy(result.data.state === 'playing' ? '已核实正在播放' : '已核实暂停播放');
}
export function musicState(data: unknown) {
  const result = mobileDeviceValues['music.status'].safeParse(data);
  return copy(states[result.success ? result.data.state : 'unknown']);
}
