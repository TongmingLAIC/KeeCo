import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  type Review,
  type Reviews,
  standard,
  playbackResult
} from '../../../../../libraries/devices/client/core';
import common from '../../../../../libraries/devices/music/client/review';
const musicControl: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('控制系统音乐播放');
  const result = mobileDeviceActions['music.control'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const { command, ref } = result.data;
  const operation = {
    play: ref ? '替换播放队列并播放' : '继续播放',
    pause: '暂停播放',
    next: '下一首',
    previous: '上一首',
    queue: '加入播放队列末尾'
  }[command];
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('在手机上核对'),
      fields: [{ label: interfaceCopy('操作'), value: interfaceCopy(operation) }],
      hint: interfaceCopy('请在手机上核对曲目，确认后控制“音乐”的播放。')
    }
  };
};
export default {
  ...common,
  'music.status': {
    describe: standard(
      'music.status',
      '仅查看系统“音乐”的播放状态，不读取歌曲、歌手或曲目标识。',
      '允许本次查询'
    ),
    outcome: playbackResult,
    completed: '已查询播放状态'
  },
  'music.control': {
    describe: musicControl,
    outcome: playbackResult,
    opened: '已交给“音乐”，请核对播放状态',
    completed: '已提交播放控制请求'
  }
} satisfies Reviews;
