import { type DevicePlugin } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'clock.alarm': {
      completedAs: 'opened',
      guide:
        '按用户指定的本地时分和标签打开 Android 系统时钟设置闹钟。只支持下一次到达的时分，不能表示指定日期或重复规则。可能直接保存，打开后让用户在时钟里核对。opened 仅表示已打开，不可声称写入成功或自动重试。'
    }
  }
} satisfies DevicePlugin;
