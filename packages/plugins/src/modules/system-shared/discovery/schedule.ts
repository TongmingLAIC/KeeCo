export const alarm = /闹钟|闹铃|叫醒我|叫我起床|\b(?:alarms?|wake me up)\b/iu;
export const timer = /倒计时|计时器|计时\s*[\d一二两三四五六七八九十]|\b(?:timers?|countdown)\b/iu;
export const manage =
  /查看|查询|查查|看看|列出|显示|已有|现有|取消|关闭|删除|停止|修改|\b(?:list|read|show|check|existing|cancel|stop|delete|change|turn off)\b/iu;
export const legacy = new Set([
  'device.alarms.read',
  'device.alarm.cancel',
  'device.appAlarms.read',
  'device.appAlarm.cancel'
]);

const calendarWrite =
  /(?:添加|加到|放到|记到|写入|写到|存入|保存到|记在|安排到|录入).{0,24}日历|(?:新建|创建|添加|安排|记下|增加).{0,16}(?:日程|日历事件)|在.{0,12}日历.{0,6}(?:添加|新建|创建|安排|写入)|\b(?:add|create|schedule)\b.{0,64}\b(?:calendar|event)\b/iu;
const reminderWrite =
  /提醒我|(?:新建|添加|创建|设置|加一条).{0,12}提醒|\b(?:remind me|(?:add|set|create) (?:a )?reminder)\b/iu;
export const reminderAtPlace = 'device.reminder.location';
function placeTrigger(part: string) {
  if (
    /(?:地点|位置)提醒|(?:到达|抵达|离开).{0,36}提醒|\bwhen I (?:arrive|leave|get to)\b/iu.test(
      part
    )
  )
    return true;
  const place = /到\s*(.{1,28})(?:时|后)提醒我/u.exec(part)?.[1];
  return (
    !!place &&
    !/^(?:时|点|早|上午|下午|下周|下月|今晚|明天|周|星期|中午|晚上)|[0-9一二三四五六七八九十]\s*[点月日时:]/u.test(
      place
    )
  );
}

export function personalScheduleTool(part: string) {
  if (
    /查看|查询|查查|看看|列出|显示|\b(?:list|read|show|check)\b/iu.test(part) &&
    !/删除|取消|修改|撤销|\b(?:delete|cancel|change|edit)\b/iu.test(part)
  ) {
    if (/日程|行程|日历.{0,10}(?:事件|安排)|\bevents?\b/iu.test(part))
      return 'device.calendar.read';
    if (/有哪些日历|日历列表|\blist calendars\b/iu.test(part)) return 'device.calendars.read';
    if (/提醒事项|\breminders?\b/iu.test(part)) return 'device.reminders.read';
  }
  if (
    manage.test(part) ||
    /从日历|更新|改到|改为|参与人|参会人|订阅|共享|日历应用|\b(?:edit|move|update|subscribe|share|invite|new calendar)\b/iu.test(
      part
    )
  )
    return;
  if (
    /^(?:请|帮我|请帮我)?打开(?:系统|手机)?(?:日历|日程)编辑器$|^(?:please )?open (?:the )?(?:system )?calendar editor$/iu.test(
      part.trim()
    )
  )
    return 'device.calendar.create';
  if (calendarWrite.test(part) && !reminderWrite.test(part))
    return /编辑器|打开.{0,6}日历|自己填|\beditor\b/iu.test(part)
      ? 'device.calendar.create'
      : 'device.event.create';
  if (reminderWrite.test(part) && !/通知|短信|邮件|\b(?:notifications?|text|email)\b/iu.test(part))
    return placeTrigger(part) ? reminderAtPlace : 'device.reminder.create';
}

export function calendarIntent(request: string) {
  const editor = /日历编辑器|日程编辑器|\bcalendar editor\b/iu.test(request);
  const localSchedule =
    /(?:本机|手机|系统|设备|苹果|iPhone|iOS|Android)(?:上)?(?:的)?(?:日历|日程|提醒事项)|\b(?:device|phone|system|apple|local) (?:calendar|reminders?)\b/iu.test(
      request
    );
  return { editor, localSchedule };
}

export function scheduleQualifier(part: string, scheduleTools: ReadonlySet<string>) {
  if (
    scheduleTools.has(reminderAtPlace) &&
    /^(?:先)?(?:让|由)?我(?:自己)?(?:在手机上)?(?:确认|核对)$/u.test(part)
  )
    return false;
  return (
    !scheduleTools.size ||
    !/^(?:我|由我|让我|请让我)?(?:自己|亲自)?选(?:择)?(?:日历|清单)$|^(?:日历|清单)由我选(?:择)?$|^(?:请)?打开日历编辑器$/u.test(
      part
    )
  );
}

export function clockMatches(name: string, request: string, preferred: ReadonlySet<string>) {
  if (name === 'device.clock.alarm' || name === 'device.timer.start') return preferred.has(name);
  if (name === 'device.notification.schedule') return /通知|\bnotifications?\b/iu.test(request);
  if (name.startsWith('device.reminder')) return /提醒事项|\breminders?\b/iu.test(request);
  return true;
}
