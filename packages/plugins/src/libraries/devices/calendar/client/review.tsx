import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import {
  type Review,
  type Reviews,
  readHint,
  queryReview,
  chosen,
  plain,
  chooseOnDevice
} from '../../client/core';
import { updateRecord } from '../../client/updateRecord';

const createEvent: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('新建日程');
  const result = mobileDeviceActions['event.create'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const event = result.data;
  return {
    action,
    device: {
      icon: 'calendar',
      confirmLabel: interfaceCopy('确认添加'),
      message: event.title,
      fields: [
        { label: interfaceCopy('全天'), value: interfaceCopy(event.allDay ? '是' : '否') },
        ...(event.allDay
          ? [
              { label: interfaceCopy('开始日期'), value: event.startAt.slice(0, 10) },
              { label: interfaceCopy('结束日期（不含）'), value: event.endAt.slice(0, 10) }
            ]
          : [
              { label: interfaceCopy('开始时间'), value: formatFullDateTime(event.startAt) },
              { label: interfaceCopy('结束时间'), value: formatFullDateTime(event.endAt) }
            ]),
        ...(event.location ? [{ label: interfaceCopy('地点'), value: event.location }] : []),
        ...(event.notes ? [{ label: interfaceCopy('备注'), value: event.notes }] : [])
      ],
      hint: interfaceCopy(
        androidPresentation()
          ? '写入手机日历。有多个可写日历时，请在手机上选择。'
          : '添加到系统默认日历。只写权限下无法回读。'
      )
    }
  };
};
const calendar: NonNullable<Review['describe']> = (tool, input) => {
  const create = tool === 'device.calendar.create';
  const action = interfaceCopy(create ? '打开系统日历' : '查看日程');
  const creation = create ? mobileDeviceActions['calendar.create'].safeParse(input) : undefined;
  const result =
    creation ??
    mobileDeviceActions[
      tool === 'device.calendar.read' ? 'calendar.read' : 'calendar.list'
    ].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const event = result.data;
  const fields = [
    { label: interfaceCopy('开始时间'), value: formatFullDateTime(event.startAt) },
    { label: interfaceCopy('结束时间'), value: formatFullDateTime(event.endAt) }
  ];
  if (creation?.success) {
    const event = creation.data;
    fields.unshift({ label: interfaceCopy('日程'), value: event.title });
    if (event.location) fields.push({ label: interfaceCopy('地点'), value: event.location });
    if (event.notes) fields.push({ label: interfaceCopy('备注'), value: event.notes });
  } else {
    fields.push(
      { label: interfaceCopy('范围'), value: interfaceCopy('仅限你允许的日历') },
      {
        ...(tool === 'device.calendar.read' && { returnedData: true as const }),
        label: interfaceCopy('可见内容'),
        value: interfaceCopy(
          tool === 'device.calendar.read'
            ? '所属日历、标题、起止时间、全天标记、地点和备注'
            : '标题、起止时间、全天标记和地点'
        )
      }
    );
  }
  return {
    action,
    device: {
      icon: 'calendar',
      fields,
      ...(tool === 'device.calendar.read'
        ? queryReview()
        : create
          ? {
              confirmLabel: action,
              hint: interfaceCopy('请在系统日历中核对并保存。')
            }
          : { hint: readHint() })
    }
  };
};
export default {
  'event.update': {
    permission: { title: '系统日历', confirm: '在手机上核对' },
    describe: updateRecord,
    unavailable: '无法修改这条日程，请在系统日历中核对是否可编辑。',
    completed: '日程已更新'
  },
  'event.create': {
    permission: { title: '系统日历', confirm: '添加到日历' },
    describe: createEvent,
    adjust: chooseOnDevice,
    completed: '日程已新建'
  },
  'event.delete': {
    describe: chosen('event.delete', '删除日程', 'calendar', '你在手机上确认的那一条日程'),
    completed: '日程已删除'
  },
  'calendars.read': {
    permission: { title: '系统日历' },
    describe: plain('calendars.read', '读取日历列表', 'calendar', '各个日历的名称和账户'),
    completed: '已读取日历列表'
  },
  'calendar.create': {
    permission: { title: '系统日历', confirm: '添加到日历', headingFromFirstField: true },
    describe: calendar,
    opened: '已交给日历应用，请在日历中核对',
    completed: '日程已保存'
  },
  'calendar.list': { describe: calendar, completed: '已读取日程' },
  'calendar.read': {
    permission: { title: '系统日历' },
    describe: calendar,
    completed: '已读取日程'
  }
} satisfies Reviews;
