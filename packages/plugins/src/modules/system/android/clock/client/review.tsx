import clockIcon from '../icon.svg';
import { clockSummary } from '../../../../../libraries/devices/clock/client/DeviceClockResult';
import { mobileDeviceActions, mobileDeviceLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews } from '../../../../../libraries/devices/client/core';

const clock: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy(mobileDeviceLabels['clock.alarm']);
  const parsed = mobileDeviceActions['clock.alarm'].safeParse(input);
  if (!parsed.success) return { action, unavailable: true };
  const { hour, minute, label } = parsed.data;
  const time = [hour, minute].map((n) => String(n).padStart(2, '0')).join(':');
  return {
    action,
    device: {
      icon: 'mobile',
      clock: { time, caption: interfaceCopy('手机本地时间'), handoff: true },
      confirmLabel: interfaceCopy('打开系统时钟'),
      message: label,
      fields: [{ clock: true, label: interfaceCopy('时间'), value: time }],
      hint: interfaceCopy('系统时钟可能直接设置闹钟，请打开后核对。')
    }
  };
};
export default {
  'clock.alarm': {
    summary: clockSummary(clockIcon),
    describe: clock,
    opened: '已交给系统时钟，请核对是否保存',
    completed: '已交给系统时钟，请核对是否保存'
  }
} satisfies Reviews;
