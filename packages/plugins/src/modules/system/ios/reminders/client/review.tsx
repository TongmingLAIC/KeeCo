import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  type Review,
  type Reviews,
  timed,
  chosen,
  plain,
  chooseOnDevice
} from '../../../../system-shared/client/reviews/core';

const locationReminder: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('新建地点提醒');
  const result = mobileDeviceActions['reminder.location'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'calendar',
      confirmLabel: interfaceCopy('确认添加'),
      message: result.data.title,
      fields: [
        {
          label: interfaceCopy('触发条件'),
          value: interfaceCopy(result.data.proximity === 'enter' ? '到达时' : '离开时')
        },
        { label: interfaceCopy('地点'), value: result.data.place },
        { label: interfaceCopy('纬度'), value: String(result.data.latitude) },
        { label: interfaceCopy('经度'), value: String(result.data.longitude) }
      ],
      hint: interfaceCopy('保存到系统默认提醒列表。触发地点提醒需要开启定位服务。')
    }
  };
};
export default {
  'reminder.location': {
    describe: locationReminder,
    adjust: chooseOnDevice,
    completed: '地点提醒已保存'
  },
  'reminder.create': {
    permission: { title: '提醒事项', confirm: '确认添加' },
    describe: timed('reminder.create', '新建提醒事项', 'calendar'),
    adjust: chooseOnDevice,
    completed: '提醒事项已新建'
  },
  'reminder.complete': {
    describe: chosen(
      'reminder.complete',
      '完成提醒事项',
      'calendar',
      '你在手机上确认的那一条提醒事项'
    ),
    completed: '提醒事项已完成'
  },
  'reminders.read': {
    permission: { title: '提醒事项' },
    describe: plain(
      'reminders.read',
      '读取提醒事项',
      'calendar',
      '提醒事项的列表、标题、备注、到期时间和完成状态'
    ),
    completed: '已读取提醒事项'
  }
} satisfies Reviews;
