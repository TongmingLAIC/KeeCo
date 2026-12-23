import { type DevicePlugin, confirmed, text, summary } from '../define.js';

export default {
  actions: {
    'notification.schedule': {
      guide: `在 at 那一刻发一条系统通知，at 必须在未来一年之内。仅用于明确要求的通知。write_unverified 时先查询定时通知，禁止重复安排。${confirmed}`
    }
  },
  catalog({ has, ios }) {
    const notify = has('notification.schedule');
    const timer = has('timer.start');
    const existing = has('alarms.read') || has('alarm.cancel');
    const notifications = ios
      ? text('iOS 定时通知', 'iOS scheduled notifications')
      : text('Android 定时通知', 'Android scheduled notifications');
    const countdown = text('系统计时器', 'Clock timer');
    const legacy = text('已有的 KeeCo 闹钟', 'Existing KeeCo alarms');
    const tags = [
      ...(notify ? [notifications] : []),
      ...(timer ? [countdown, text('倒计时', 'Countdown')] : []),
      ...(existing ? [legacy] : [])
    ];
    return {
      name:
        notify && timer
          ? text('Android 定时通知与系统计时器', 'Android scheduled notifications and Clock timer')
          : tags[0]!,
      localizedTags: tags,
      ...summary(
        notify &&
          text('在指定时间收到一条 KeeCo 通知。', 'Get a KeeCo notification at a time you choose.'),
        timer &&
          text(
            '倒计时将交给系统时钟，请在时钟里核对是否开始。',
            'Check the Clock app to see whether a requested timer started.'
          ),
        existing &&
          text('仅管理 KeeCo 以前设置的闹钟。', 'Manage only existing alarms set by KeeCo.')
      )
    };
  }
} satisfies DevicePlugin;
