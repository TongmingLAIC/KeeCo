import clockIcon from '../icon.svg';
import { clockSummary } from '../../../../../libraries/devices/clock/client/DeviceClockResult';
import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews, plain } from '../../../../../libraries/devices/client/core';
import common from '../../../../../libraries/devices/alarms/client/review';
const cancelAlarm: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('取消闹钟或倒计时');
  const result = mobileDeviceActions['alarm.cancel'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('在手机上核对'),
      fields: [{ label: interfaceCopy('对象'), value: interfaceCopy('一个闹钟或倒计时') }],
      hint: interfaceCopy('请在手机上核对时间和标签，再确认取消。')
    }
  };
};
const timer: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('开始计时');
  const result = mobileDeviceActions['timer.start'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const { seconds, label } = result.data;
  return {
    action,
    device: {
      icon: 'mobile',
      clock: {
        time: [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
          .map((value) => String(value).padStart(2, '0'))
          .join(':'),
        caption: interfaceCopy('计时器'),
        handoff: true
      },
      confirmLabel: interfaceCopy('打开系统时钟'),
      message: label,
      fields: [
        {
          clock: true,
          label: interfaceCopy('时长'),
          value: [
            [Math.floor(seconds / 3600), '小时'],
            [Math.floor((seconds % 3600) / 60), '分钟'],
            [seconds % 60, '秒']
          ]
            .filter(([value]) => value)
            .map(([value, unit]) => `${value} ${interfaceCopy(String(unit))}`)
            .join(' ')
        }
      ],
      hint: interfaceCopy('系统时钟可能立即开始计时，请打开后核对。')
    }
  };
};
export default {
  ...common,
  'alarm.cancel': {
    describe: cancelAlarm,
    unavailable: '无法核对这项闹钟或倒计时，请重新查看列表',
    completed: '已取消所选闹钟或倒计时'
  },
  'timer.start': {
    permission: { title: '计时器', confirm: '打开系统时钟' },
    summary: clockSummary(clockIcon),
    describe: timer,
    opened: '已交给系统时钟',
    completed: '已交给系统时钟'
  },
  'alarms.read': {
    describe: plain(
      'alarms.read',
      '读取已设的闹钟',
      'mobile',
      '仅限 KeeCo 设置的闹钟和倒计时的状态及时间'
    ),
    completed: '已读取闹钟'
  }
} satisfies Reviews;
