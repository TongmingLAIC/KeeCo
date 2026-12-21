import type { Review } from '../../../../system-shared/client/reviews/core';
import { clockSummary } from '../../../../system-shared/client/DeviceClockResult';
const retired: Readonly<Record<string, Review>> = {
  'alarm.set': {
    summary: clockSummary,
    opened: '已交给时钟，请到“时钟”核对结果',
    completed: '闹钟已设好'
  },
  'appAlarm.create': { completed: '已创建 KeeCo 闹钟' },
  'appTimer.start': { completed: '已启动 KeeCo 倒计时' }
};

export default retired;
