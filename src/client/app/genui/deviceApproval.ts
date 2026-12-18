import {
  mobileDeviceActions,
  mobileSettingLabels,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';

type Detail = Pick<ApprovalRequest, 'action' | 'device' | 'unavailable'>;
const readHint = () =>
  interfaceCopy('允许后，还需要在手机上确认这次读取；首次读取时系统会询问是否允许访问。');

export function deviceApproval(tool: unknown, input: unknown): Detail | undefined {
  const detail = describeDeviceAction(tool, input);
  if (!detail?.device || typeof tool !== 'string') return detail;
  const action = tool.slice('device.'.length);
  if (!Object.hasOwn(mobileDeviceActions, action)) return detail;
  detail.device.operation = action as MobileDeviceAction;
  if (action === 'location.read') {
    detail.device.fields.push(
      { label: interfaceCopy('使用范围'), value: interfaceCopy('本次查询') },
      { label: interfaceCopy('接收方'), value: interfaceCopy('当前任务') }
    );
  }
  if (action === 'media.pick') {
    detail.device.fields.push(
      { label: interfaceCopy('选择方式'), value: interfaceCopy('系统照片选择器') },
      { label: interfaceCopy('读取范围'), value: interfaceCopy('仅本次选择的内容') }
    );
  }
  if (action === 'contact.pick') {
    detail.device.fields.unshift({
      label: interfaceCopy('数据来源'),
      value: interfaceCopy('系统通讯录')
    });
  }
  if (action === 'music.read') {
    const result = mobileDeviceActions['music.read'].safeParse(input);
    if (result.success) {
      detail.device.fields = [
        ...(result.data.query ? [{ label: interfaceCopy('搜索'), value: result.data.query }] : []),
        { label: interfaceCopy('曲目'), value: interfaceCopy('标题和时长') },
        { label: interfaceCopy('艺人'), value: interfaceCopy('歌手名称') },
        { label: interfaceCopy('专辑'), value: interfaceCopy('专辑名称') }
      ];
      detail.device.hint = interfaceCopy('只读取歌曲信息，音频文件仍保留在设备上。') + readHint();
    }
  }
  if (action === 'folder.grant') {
    detail.device.fields = [
      { label: interfaceCopy('选择方式'), value: interfaceCopy('系统文件选择器') },
      { label: interfaceCopy('访问范围'), value: interfaceCopy('选中的文件夹') },
      { label: interfaceCopy('可用操作'), value: interfaceCopy('列出文件、取用资料') }
    ];
    detail.device.hint = interfaceCopy(
      '只选择本次任务所需的文件夹。你可以随时撤回授权，每次列出或取用文件都需要在手机上确认。'
    );
  }
  if (action === 'file.share') {
    detail.device.fields.push({
      label: interfaceCopy('分享目标'),
      value: interfaceCopy('在系统分享面板中选择')
    });
  }
  if (action === 'bluetooth.read') {
    detail.device.fields = [
      { label: interfaceCopy('读取范围'), value: interfaceCopy('已配对的设备') },
      { label: interfaceCopy('包含信息'), value: interfaceCopy('设备名称和类型') }
    ];
    detail.device.hint = interfaceCopy('本次读取配对列表，不会连接设备或更改配对关系。');
  }
  if (action === 'steps.read' || action === 'usage.read' || action === 'calls.read') {
    const parsed = mobileDeviceActions[action].safeParse(input);
    if (parsed.success) {
      const { startAt, endAt } = parsed.data;
      if (action === 'usage.read' && startAt && endAt) {
        detail.device.fields.push({
          label: interfaceCopy('统计周期'),
          value: [formatFullDateTime(startAt), formatFullDateTime(endAt)].join(' →\n')
        });
        return detail;
      }
      if (startAt)
        detail.device.fields.push({
          label: interfaceCopy('开始时间'),
          value: formatFullDateTime(startAt)
        });
      if (endAt)
        detail.device.fields.push({
          label: interfaceCopy('结束时间'),
          value: formatFullDateTime(endAt)
        });
    }
  }
  return detail;
}

function describeDeviceAction(tool: unknown, input: unknown): Detail | undefined {
  if (
    tool === 'device.media.pick' ||
    tool === 'device.file.share' ||
    tool === 'device.share.text'
  ) {
    const name =
      tool === 'device.media.pick'
        ? 'media.pick'
        : tool === 'device.file.share'
          ? 'file.share'
          : 'share.text';
    const pick = name === 'media.pick';
    const action = interfaceCopy(pick ? '选择照片或视频' : '打开分享面板');
    const parsed = mobileDeviceActions[name].safeParse(input);
    if (!parsed.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        ...('text' in parsed.data ? { message: parsed.data.text } : {}),
        fields: [
          {
            label: interfaceCopy('操作'),
            value: interfaceCopy(
              pick ? '选择照片或视频' : name === 'file.share' ? '分享文件' : '分享文本'
            )
          },
          ...('attachmentId' in parsed.data
            ? [
                {
                  label: interfaceCopy('附件编号末尾'),
                  value: parsed.data.attachmentId.slice(-12)
                }
              ]
            : [])
        ],
        hint: interfaceCopy(
          pick
            ? '仅会读取本次选择的媒体。'
            : name === 'file.share'
              ? '请在系统分享面板核对文件和接收方，无法确认时请取消。'
              : '请在系统分享面板中选择接收方。'
        )
      }
    };
  }
  if (tool === 'device.sms.compose') {
    const action = interfaceCopy('打开系统短信');
    const result = mobileDeviceActions['sms.compose'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'chat',
        message: result.data.body,
        fields: result.data.recipients.map((number) => ({
          label: interfaceCopy('收件人'),
          value: number,
          masked: number.replace(/\d(?=(?:\D*\d){4})/g, '•')
        })),
        hint: interfaceCopy('允许后，还需要在短信应用中手动发送。')
      }
    };
  }
  if (tool === 'device.contact.pick') {
    const action = interfaceCopy('选择联系人');
    if (!mobileDeviceActions['contact.pick'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'profile',
        fields: [
          { label: interfaceCopy('操作'), value: interfaceCopy('选择一个电话号码') },
          { label: interfaceCopy('可见内容'), value: interfaceCopy('所选姓名与号码') }
        ],
        hint: interfaceCopy('只会将你选中的姓名与号码提供给当前任务。')
      }
    };
  }
  if (tool === 'device.contacts.read') {
    const action = interfaceCopy('读取手机通讯录');
    const result = mobileDeviceActions['contacts.read'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { name, phoneNumber } = result.data;
    return {
      action,
      device: {
        icon: 'profile',
        fields: [
          {
            label: interfaceCopy('范围'),
            value: name ?? phoneNumber ?? interfaceCopy('全部联系人')
          },
          { label: interfaceCopy('可见内容'), value: interfaceCopy('姓名、单位、电话和邮箱') }
        ],
        hint: readHint()
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(timed, tool)) {
    const [name, title, icon] = timed[tool as keyof typeof timed];
    const action = interfaceCopy(title);
    const result = mobileDeviceActions[name].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { at, dueAt, label, title: heading, notes, body } = result.data as Record<string, string>;
    const time = at ?? dueAt;
    return {
      action,
      device: {
        icon,
        message: label ?? heading,
        fields: [
          ...(time && name === 'reminder.create'
            ? [
                { label: interfaceCopy('日期'), value: formatFullDateTime(time).slice(0, 10) },
                { label: interfaceCopy('提醒时间'), value: formatFullDateTime(time).slice(11) }
              ]
            : time
              ? [{ label: interfaceCopy('时间'), value: formatFullDateTime(time) }]
              : []),
          ...((notes ?? body) ? [{ label: interfaceCopy('备注'), value: notes ?? body }] : [])
        ],
        hint: direct(true)
      }
    };
  }
  if (tool === 'device.event.create') {
    const action = interfaceCopy('直接新建日程');
    const result = mobileDeviceActions['event.create'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const event = result.data;
    return {
      action,
      device: {
        icon: 'calendar',
        message: event.title,
        fields: [
          { label: interfaceCopy('全天'), value: interfaceCopy(event.allDay ? '是' : '否') },
          { label: interfaceCopy('开始时间'), value: formatFullDateTime(event.startAt) },
          { label: interfaceCopy('结束时间'), value: formatFullDateTime(event.endAt) },
          ...(event.location ? [{ label: interfaceCopy('地点'), value: event.location }] : []),
          ...(event.notes ? [{ label: interfaceCopy('备注'), value: event.notes }] : [])
        ],
        hint: direct(true)
      }
    };
  }
  if (tool === 'device.contact.create') {
    const action = interfaceCopy('新建联系人');
    const result = mobileDeviceActions['contact.create'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const contact = result.data;
    return {
      action,
      device: {
        icon: 'profile',
        message: contact.name,
        fields: [
          ...(contact.organization
            ? [{ label: interfaceCopy('单位'), value: contact.organization }]
            : []),
          ...(contact.phoneNumbers ?? []).map((value) => ({
            label: interfaceCopy('电话'),
            value
          })),
          ...(contact.emailAddresses ?? []).map((value) => ({
            label: interfaceCopy('邮箱'),
            value
          }))
        ],
        hint: direct()
      }
    };
  }
  if (tool === 'device.timer.start') {
    const action = interfaceCopy('开始计时');
    const result = mobileDeviceActions['timer.start'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { seconds, label } = result.data;
    return {
      action,
      device: {
        icon: 'mobile',
        message: label,
        fields: [
          {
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
        hint: interfaceCopy('允许后开始计时，到点时手机会响铃。')
      }
    };
  }
  if (tool === 'device.home.set') {
    const action = interfaceCopy('操作家庭设备');
    const result = mobileDeviceActions['home.set'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { on, brightness } = result.data;
    return {
      action,
      device: {
        icon: 'mobile',
        fields: [
          { label: interfaceCopy('对象'), value: interfaceCopy('你在手机上确认的那一个设备') },
          ...(on === undefined
            ? []
            : [{ label: interfaceCopy('开关'), value: interfaceCopy(on ? '开' : '关') }]),
          ...(brightness === undefined
            ? []
            : [{ label: interfaceCopy('亮度'), value: `${brightness}%` }])
        ],
        hint: interfaceCopy('允许后，手机上会显示具体是哪一项，由你确认。')
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(chosen, tool)) {
    const [name, title, icon, subject] = chosen[tool as keyof typeof chosen];
    const action = interfaceCopy(title);
    if (!mobileDeviceActions[name].safeParse(input).success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon,
        fields: [{ label: interfaceCopy('对象'), value: interfaceCopy(subject) }],
        hint: interfaceCopy('允许后，手机上会显示具体是哪一项，由你确认。')
      }
    };
  }
  if (tool === 'device.settings.set' || tool === 'device.settings.open') {
    const set = tool === 'device.settings.set';
    const action = interfaceCopy(set ? '修改系统设置' : '打开系统设置页');
    const result = mobileDeviceActions[set ? 'settings.set' : 'settings.open'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const value = 'value' in result.data ? result.data.value : undefined;
    // Android separates display writes and notification policy access. Stream volume needs neither.
    const key = result.data.key;
    const settingsPermission =
      key === 'display.brightness' || key === 'display.screen-timeout'
        ? ('settings-write' as const)
        : key === 'sound.ringer-mode' || key === 'focus.do-not-disturb'
          ? ('do-not-disturb' as const)
          : undefined;
    return {
      action,
      device: {
        icon: 'mobile' as const,
        ...(set && settingsPermission ? { settingsPermission } : {}),
        fields: [
          {
            label: interfaceCopy('设置项'),
            value: interfaceCopy(mobileSettingLabels[result.data.key])
          },
          ...(value === undefined
            ? []
            : [
                {
                  label: interfaceCopy('目标值'),
                  value:
                    typeof value === 'number'
                      ? key === 'display.brightness'
                        ? `${value}%`
                        : String(value)
                      : interfaceCopy(settingValues[String(value)]!)
                }
              ])
        ],
        hint: set ? direct() : interfaceCopy('允许后会打开系统页面，由你自己操作。')
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(plain, tool)) {
    const [name, title, icon, visible] = plain[tool as keyof typeof plain];
    const action = interfaceCopy(title);
    if (!mobileDeviceActions[name].safeParse(input).success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon,
        fields: [{ label: interfaceCopy('可见内容'), value: interfaceCopy(visible) }],
        hint: (unprompted as readonly string[]).includes(name)
          ? interfaceCopy('这项操作不需要系统权限。')
          : name === 'alarm.cancel'
            ? direct()
            : readHint()
      }
    };
  }
  if (tool === 'device.photos.read' || tool === 'device.photo.fetch') {
    const list = tool === 'device.photos.read';
    const action = interfaceCopy(list ? '读取手机相册' : '取用相册照片');
    const result = mobileDeviceActions[list ? 'photos.read' : 'photo.fetch'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { startAt, endAt } = result.data as { startAt?: string; endAt?: string };
    return {
      action,
      device: {
        icon: 'mobile',
        fields: list
          ? [
              ...(startAt
                ? [{ label: interfaceCopy('开始时间'), value: formatFullDateTime(startAt) }]
                : []),
              ...(endAt
                ? [{ label: interfaceCopy('结束时间'), value: formatFullDateTime(endAt) }]
                : []),
              {
                label: interfaceCopy('可见内容'),
                value: interfaceCopy('拍摄时间、地点、尺寸和时长')
              }
            ]
          : [
              {
                label: interfaceCopy('可见内容'),
                value: interfaceCopy('你在手机上确认的那张照片或那段视频')
              }
            ],
        hint: readHint()
      }
    };
  }
  if (
    tool === 'device.calendar.create' ||
    tool === 'device.calendar.list' ||
    tool === 'device.calendar.read'
  ) {
    const create = tool === 'device.calendar.create';
    const action = interfaceCopy(create ? '打开系统日历' : '读取手机日历');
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
    }
    return {
      action,
      device: {
        icon: 'calendar',
        fields,
        hint:
          tool === 'device.calendar.read'
            ? readHint()
            : interfaceCopy(
                create
                  ? '请核对本地时间。允许后仍需在系统日历中保存。'
                  : '将向当前任务提供此时间段内的日程，最多 100 条。'
              )
      }
    };
  }
}

/** The card shows the whole effect, so the person's approval is the confirmation. */
const direct = (timed = false) =>
  interfaceCopy(
    timed
      ? '请核对本地时间。允许后直接执行，手机上不再另行确认；首次使用时系统会询问权限。'
      : '允许后直接执行，手机上不再另行确认；首次使用时系统会询问权限。'
  );
const unprompted = [
  'status.read',
  'settings.read',
  'access.read',
  'folders.read',
  'folder.revoke',
  'signals.read'
];
// The card cannot show what a ref names; the device shows it before anything changes.
const chosen = {
  'device.event.delete': ['event.delete', '删除日程', 'calendar', '你在手机上确认的那一条日程'],
  'device.contact.delete': [
    'contact.delete',
    '删除联系人',
    'profile',
    '你在手机上确认的那一位联系人'
  ],
  'device.reminder.complete': [
    'reminder.complete',
    '完成提醒事项',
    'calendar',
    '你在手机上确认的那一条提醒事项'
  ],
  'device.folder.grant': [
    'folder.grant',
    '选择可访问的文件夹',
    'mobile',
    '你在系统界面里选的文件夹'
  ]
} as const;
const timed = {
  'device.reminder.create': ['reminder.create', '新建提醒事项', 'calendar'],
  'device.alarm.set': ['alarm.set', '设闹钟', 'mobile'],
  'device.notification.schedule': ['notification.schedule', '定时发系统通知', 'mobile']
} as const;
const settingValues: Record<string, string> = {
  true: '开',
  false: '关',
  normal: '响铃',
  vibrate: '振动',
  silent: '静音'
};
const plain = {
  'device.settings.read': [
    'settings.read',
    '读取系统设置',
    'mobile',
    '亮度、音量、勿扰和网络开关等设置的当前值'
  ],
  'device.status.read': [
    'status.read',
    '读取手机状态',
    'mobile',
    '电量、网络、存储空间、时区和系统版本'
  ],
  'device.access.read': ['access.read', '查看系统授权状态', 'mobile', '各项系统授权是否已经允许'],
  'device.calendars.read': ['calendars.read', '读取日历列表', 'calendar', '各个日历的名称和账户'],
  'device.albums.read': ['albums.read', '读取相簿列表', 'mobile', '相簿的名称和数量'],
  'device.usage.read': ['usage.read', '读取应用使用情况', 'mobile', '各应用在前台的时长'],
  'device.bluetooth.read': [
    'bluetooth.read',
    '读取已配对的蓝牙设备',
    'mobile',
    '已配对设备的名称和类型'
  ],
  'device.steps.read': ['steps.read', '读取步数', 'mobile', '步数、步行距离和爬楼层数'],
  'device.music.read': ['music.read', '读取音乐库', 'mobile', '歌曲的标题、歌手、专辑和时长'],
  'device.folders.read': ['folders.read', '读取已授权的文件夹', 'mobile', '已授权文件夹的名称'],
  'device.folder.list': ['folder.list', '列出文件夹内容', 'mobile', '文件的名称、大小和修改时间'],
  'device.folder.fetch': [
    'folder.fetch',
    '取用文件夹里的文件',
    'mobile',
    '你在手机上确认的那个文件'
  ],
  'device.folder.revoke': ['folder.revoke', '撤回文件夹授权', 'mobile', '不读取任何内容'],
  'device.mms.read': ['mms.read', '读取彩信', 'chat', '彩信的号码、主题和文字，验证码除外'],
  'device.location.read': ['location.read', '读取当前位置', 'mobile', '当前位置和地名'],
  'device.reminders.read': [
    'reminders.read',
    '读取提醒事项',
    'calendar',
    '提醒事项的标题、备注和时间'
  ],
  'device.alarms.read': ['alarms.read', '读取已设的闹钟', 'mobile', 'KeeCo 设的闹钟'],
  'device.alarm.cancel': ['alarm.cancel', '取消闹钟', 'mobile', 'KeeCo 设的一个闹钟'],
  'device.sms.read': ['sms.read', '读取短信', 'chat', '短信的号码、时间和正文，验证码除外'],
  'device.calls.read': ['calls.read', '读取通话记录', 'mobile', '通话的号码、姓名、时间和时长'],
  'device.systemNotifications.read': [
    'systemNotifications.read',
    '读取系统通知',
    'mobile',
    '你选中的应用在通知栏里现有的通知，验证码除外'
  ],
  'device.signals.read': [
    'signals.read',
    '读取新到的短信、来电和通知',
    'chat',
    '你订阅的短信、未接来电和通知里新到的内容，验证码除外'
  ],
  'device.weather.read': ['weather.read', '读取天气', 'mobile', '当前位置的天气和预报'],
  'device.wifi.read': ['wifi.read', '读取 Wi-Fi 名称', 'mobile', '现在连着的 Wi-Fi 的名称'],
  'device.home.read': [
    'home.read',
    '读取家庭设备',
    'mobile',
    '“家庭”里设备的名称、房间、类型和开关状态'
  ]
} as const;
const completed: Record<string, string> = {
  'device.calendar.read': '已读取日程',
  'device.contacts.read': '已读取联系人',
  'device.photos.read': '已读取相册',
  'device.photo.fetch': '已取用照片',
  'device.status.read': '已读取手机状态',
  'device.location.read': '已读取位置',
  'device.reminders.read': '已读取提醒事项',
  'device.reminder.create': '提醒事项已新建',
  'device.alarms.read': '已读取闹钟',
  'device.alarm.set': '闹钟已设好',
  'device.alarm.cancel': '闹钟已取消',
  'device.notification.schedule': '通知已排定',
  'device.settings.read': '已读取系统设置',
  'device.settings.set': '系统设置已修改',
  'device.settings.open': '已打开系统设置页',
  'device.sms.read': '已读取短信',
  'device.calls.read': '已读取通话记录',
  'device.systemNotifications.read': '已读取系统通知',
  'device.access.read': '已查看系统授权状态',
  'device.calendars.read': '已读取日历列表',
  'device.albums.read': '已读取相簿列表',
  'device.usage.read': '已读取应用使用情况',
  'device.bluetooth.read': '已读取蓝牙设备',
  'device.steps.read': '已读取步数',
  'device.music.read': '已读取音乐库',
  'device.folders.read': '已读取文件夹列表',
  'device.folder.list': '已列出文件夹内容',
  'device.folder.fetch': '已取用文件',
  'device.folder.grant': '文件夹已授权',
  'device.folder.revoke': '文件夹授权已撤回',
  'device.mms.read': '已读取彩信',
  'device.event.create': '日程已新建',
  'device.event.delete': '日程已删除',
  'device.contact.create': '联系人已新建',
  'device.contact.delete': '联系人已删除',
  'device.reminder.complete': '提醒事项已完成',
  'device.timer.start': '计时已开始',
  'device.signals.read': '已读取新到的内容',
  'device.weather.read': '已读取天气',
  'device.wifi.read': '已读取 Wi-Fi 名称',
  'device.home.read': '已读取家庭设备',
  'device.home.set': '家庭设备已操作'
};
const reads = new Set<unknown>(Object.keys(completed));

export function deviceOutcome(tool: unknown, output: unknown) {
  if (
    tool !== 'device.calendar.create' &&
    tool !== 'device.sms.compose' &&
    tool !== 'device.contact.pick' &&
    tool !== 'device.calendar.list' &&
    !reads.has(tool)
  )
    return;
  if (!output || typeof output !== 'object') return;
  if ('isError' in output && output.isError === true) return interfaceCopy('操作失败');
  const result =
    'isError' in output && output.isError === false && 'value' in output ? output.value : output;
  if (!result || typeof result !== 'object' || !('status' in result)) return;
  if (result.status === 'failed')
    return interfaceCopy(
      'code' in result && result.code === 'permission_denied'
        ? '系统设置未允许访问'
        : 'code' in result && result.code === 'settings_panel_required'
          ? '需要你在系统页面里切换'
          : 'code' in result && result.code === 'outside_scope'
            ? '不在你允许读取的范围内'
            : 'code' in result && result.code === 'model_not_allowed'
              ? '当前模型未被允许接收手机数据'
              : '操作失败'
    );
  if (result.status === 'cancelled') return interfaceCopy('已取消系统操作');
  if (tool === 'device.sms.compose' && result.status === 'opened')
    return interfaceCopy('已打开短信编辑器');
  if (tool === 'device.settings.open' && result.status === 'opened')
    return interfaceCopy('已打开系统设置页');
  if (tool === 'device.timer.start' && result.status === 'opened')
    return interfaceCopy('已交给系统时钟');
  if (tool === 'device.calendar.create' && result.status === 'opened')
    return interfaceCopy('已打开日历编辑器');
  if (tool === 'device.calendar.create' && result.status === 'completed')
    return interfaceCopy('日程已保存');
  if (tool === 'device.contact.pick' && result.status === 'completed')
    return interfaceCopy('已选择联系人');
  if (tool === 'device.calendar.list' && result.status === 'completed')
    return interfaceCopy('已读取日程');
  if (typeof tool === 'string' && completed[tool] && result.status === 'completed')
    return interfaceCopy(completed[tool]);
}
