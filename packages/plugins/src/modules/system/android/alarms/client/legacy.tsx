import type { Review } from '../../../../../libraries/devices/client/core';
import clockIcon from '../icon.svg';
import { clockSummary } from '../../../../../libraries/devices/clock/client/DeviceClockResult';
const retired: Readonly<Record<string, Review>> = {
  'alarm.set': {
    summary: clockSummary(clockIcon),
    opened: '已交给时钟，请到“时钟”核对结果',
    completed: '闹钟已设好'
  },
  'appAlarm.create': { completed: '已创建 KeeCo 闹钟' },
  'appTimer.start': { completed: '已启动 KeeCo 倒计时' }
};

export default retired;
