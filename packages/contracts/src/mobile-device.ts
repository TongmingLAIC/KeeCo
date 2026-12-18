import { z } from 'zod';

const phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9][0-9 ()-]{0,31}$/u);
const text = z.string().min(1).max(8000);
const timestamp = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Date.parse(value) >= 0 && Date.parse(value) <= 4102444800000);
const interval = { startAt: timestamp, endAt: timestamp };
const validInterval = (value: { startAt: string; endAt: string }) =>
  Date.parse(value.endAt) > Date.parse(value.startAt) &&
  Date.parse(value.endAt) - Date.parse(value.startAt) <= 31 * 86400000;
export const mobileContact = z.strictObject({
  name: z.string().max(500),
  phoneNumber: z.string().max(100)
});
export const mobileCalendarEvent = z.strictObject({
  title: z.string().max(500),
  startMs: z.number().finite(),
  endMs: z.number().finite(),
  allDay: z.boolean(),
  location: z.string().max(500)
});
/** One page of a read. A returned cursor continues the same query; it is not an entity ID. */
export const mobileDeviceCursor = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const page = {
  limit: z.number().int().min(1).max(100).optional(),
  cursor: mobileDeviceCursor.optional()
};
export const mobileDeviceReference = z.string().min(1).max(512);
const labelled = (max: number) =>
  z.array(z.strictObject({ label: z.string().max(100), value: z.string().max(max) })).max(10);
export const mobileCalendarRecord = z.strictObject({
  ref: mobileDeviceReference,
  calendar: z.string().max(500),
  title: z.string().max(500),
  startsAt: timestamp,
  endsAt: timestamp,
  allDay: z.boolean(),
  location: z.string().max(500),
  notes: z.string().max(2000)
});
export const mobileContactRecord = z.strictObject({
  ref: mobileDeviceReference,
  name: z.string().max(500),
  organization: z.string().max(500),
  phoneNumbers: labelled(100),
  emailAddresses: labelled(320)
});
export const mobilePhotoRecord = z.strictObject({
  ref: mobileDeviceReference,
  takenAt: timestamp,
  width: z.number().int().min(0).max(100000),
  height: z.number().int().min(0).max(100000),
  favorite: z.boolean(),
  screenshot: z.boolean(),
  kind: z.enum(['photo', 'video']),
  durationSeconds: z.number().int().min(0).max(864000).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional()
});
export const mobileAlbumRecord = z.strictObject({
  ref: mobileDeviceReference,
  title: z.string().max(500),
  count: z.number().int().min(0).max(10000000)
});
export const mobileReminderRecord = z.strictObject({
  ref: mobileDeviceReference,
  list: z.string().max(500),
  title: z.string().max(500),
  notes: z.string().max(2000),
  dueAt: timestamp.optional(),
  completed: z.boolean()
});
export const mobileAlarmRecord = z.strictObject({
  ref: z.string().uuid(),
  at: timestamp.optional(),
  state: z.enum(['scheduled', 'countdown', 'paused', 'alerting'])
});
export const mobileDeviceStatus = z.strictObject({
  batteryPercent: z.number().int().min(0).max(100).optional(),
  charging: z.boolean(),
  lowPowerMode: z.boolean(),
  network: z.enum(['wifi', 'cellular', 'wired', 'other', 'none']),
  networkMetered: z.boolean(),
  thermal: z.enum(['nominal', 'fair', 'serious', 'critical']),
  timeZone: z.string().max(100),
  locale: z.string().max(100),
  model: z.string().max(100),
  system: z.string().max(100),
  storageFreeBytes: z.number().int().min(0).optional(),
  storageTotalBytes: z.number().int().min(0).optional(),
  audioOutput: z.string().max(200).optional()
});
export const mobileLocation = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().min(0).max(100000000),
  place: z.string().max(500),
  capturedAt: timestamp
});
export const mobileSmsRecord = z.strictObject({
  ref: mobileDeviceReference,
  number: z.string().max(100),
  at: timestamp,
  body: z.string().max(2000),
  read: z.boolean(),
  direction: z.enum(['received', 'sent']),
  redacted: z.literal(true).optional()
});
export const mobileCallRecord = z.strictObject({
  ref: mobileDeviceReference,
  number: z.string().max(100),
  name: z.string().max(500),
  at: timestamp,
  durationSeconds: z.number().int().min(0).max(864000),
  direction: z.enum(['incoming', 'outgoing', 'missed', 'rejected', 'other'])
});
export const mobileMmsRecord = z.strictObject({
  ref: mobileDeviceReference,
  number: z.string().max(100),
  at: timestamp,
  subject: z.string().max(500),
  body: z.string().max(2000),
  attachments: z.number().int().min(0).max(100),
  direction: z.enum(['received', 'sent']),
  redacted: z.literal(true).optional()
});
export const mobileUsageRecord = z.strictObject({
  ref: mobileDeviceReference,
  app: z.string().max(255),
  appName: z.string().max(500),
  foregroundSeconds: z
    .number()
    .int()
    .min(0)
    .max(31 * 86400),
  lastUsedAt: timestamp.optional()
});
export const mobileBluetoothRecord = z.strictObject({
  ref: mobileDeviceReference,
  name: z.string().max(500),
  kind: z.enum(['audio', 'computer', 'phone', 'wearable', 'input', 'other'])
});
export const mobileSongRecord = z.strictObject({
  ref: mobileDeviceReference,
  title: z.string().max(500),
  artist: z.string().max(500),
  album: z.string().max(500),
  durationSeconds: z.number().int().min(0).max(864000),
  playCount: z.number().int().min(0).optional(),
  lastPlayedAt: timestamp.optional()
});
export const mobileSteps = z.strictObject({
  steps: z.number().int().min(0).max(10000000),
  distanceMeters: z.number().min(0).max(100000000).optional(),
  floorsAscended: z.number().int().min(0).max(100000).optional(),
  startAt: timestamp,
  endAt: timestamp
});
/** A folder the person chose in the system picker. Only what lies under it can be listed or fetched. */
export const mobileFolderRecord = z.strictObject({
  ref: mobileDeviceReference,
  name: z.string().max(500)
});
export const mobileFolderEntry = z.strictObject({
  name: z.string().max(255),
  path: z.string().max(1024),
  kind: z.enum(['file', 'folder']),
  sizeBytes: z.number().int().min(0).optional(),
  modifiedAt: timestamp.optional()
});
/** Relative to the granted folder. It can never climb out of it. */
const folderPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      [...value].every((char) => char !== '\\' && char.charCodeAt(0) >= 32) &&
      value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
export const mobileAppRecord = z.strictObject({
  ref: z.string().regex(/^[A-Za-z0-9._]{1,255}$/),
  name: z.string().max(500)
});
const celsius = z.number().min(-100).max(100);
/** `attribution` is the provider's required credit; show it wherever the weather is shown. */
export const mobileWeather = z.strictObject({
  place: z.string().max(500),
  capturedAt: timestamp,
  current: z.strictObject({
    condition: z.string().max(100),
    temperatureC: celsius,
    feelsLikeC: celsius.optional(),
    humidityPercent: z.number().int().min(0).max(100).optional(),
    windKph: z.number().min(0).max(500).optional(),
    uvIndex: z.number().int().min(0).max(20).optional()
  }),
  days: z
    .array(
      z.strictObject({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        condition: z.string().max(100),
        highC: celsius,
        lowC: celsius,
        precipitationChancePercent: z.number().int().min(0).max(100).optional()
      })
    )
    .max(10),
  attribution: z.strictObject({ name: z.string().max(100), url: z.string().url().max(500) })
});
export const mobileWifi = z.strictObject({
  connected: z.boolean(),
  name: z.string().max(100).optional()
});
export const mobileHomeRecord = z.strictObject({
  ref: mobileDeviceReference,
  home: z.string().max(500),
  room: z.string().max(500),
  name: z.string().max(500),
  kind: z.enum([
    'light',
    'switch',
    'outlet',
    'fan',
    'thermostat',
    'lock',
    'blind',
    'sensor',
    'other'
  ]),
  reachable: z.boolean(),
  on: z.boolean().optional(),
  brightness: z.number().int().min(0).max(100).optional()
});
export const mobileCalendarList = z.strictObject({
  ref: mobileDeviceReference,
  title: z.string().max(500),
  account: z.string().max(500)
});
/** The system permissions and special accesses that gate device data. */
export const mobilePermissions = {
  calendar: '日历',
  contacts: '通讯录',
  photos: '照片',
  reminders: '提醒事项',
  location: '位置',
  sms: '短信',
  calls: '通话记录',
  notifications: '发送通知',
  'notification-access': '通知使用权',
  alarms: '闹钟',
  'settings-write': '修改系统设置',
  'do-not-disturb': '勿扰模式',
  usage: '使用情况访问',
  motion: '运动与健身',
  music: '媒体与音乐',
  bluetooth: '附近的设备',
  home: '家庭',
  focus: '专注模式'
} as const;
export type MobilePermission = keyof typeof mobilePermissions;
const permission = z.enum(
  Object.keys(mobilePermissions) as [MobilePermission, ...MobilePermission[]]
);
export const mobilePermissionState = z.strictObject({
  permission,
  state: z.enum(['granted', 'limited', 'denied', 'not-determined', 'unavailable'])
});
export const mobileAccess = z.strictObject({ access: z.array(mobilePermissionState).max(18) });
/** Text or one file another app handed to KeeCo through the system share sheet. */
export const mobileSharedText = z.strictObject({ text: z.string().max(8000) });
export const mobileSystemNotificationRecord = z.strictObject({
  ref: mobileDeviceReference,
  app: z.string().max(255),
  appName: z.string().max(500),
  title: z.string().max(500),
  text: z.string().max(2000),
  at: timestamp,
  redacted: z.literal(true).optional()
});
/** What arrived on the phone since the last look, for a domain the person subscribed. `subscribed`
 * in the domain's scope turns its source on; nothing is collected before that. */
export const mobileDeviceSignalSources = {
  sms: mobileSmsRecord,
  calls: mobileCallRecord,
  notifications: mobileSystemNotificationRecord
} as const;
export type MobileDeviceSignalSource = keyof typeof mobileDeviceSignalSources;
const signalSource = z.enum(
  Object.keys(mobileDeviceSignalSources) as [
    MobileDeviceSignalSource,
    ...MobileDeviceSignalSource[]
  ]
);
export const mobileDeviceSignal = z.strictObject({
  ref: z.string().uuid(),
  source: signalSource,
  at: timestamp,
  record: z.union([mobileSmsRecord, mobileCallRecord, mobileSystemNotificationRecord])
});
/** One read a run made. It holds what was asked and how much came back, never the content. */
export const mobileAccessRecord = z.strictObject({
  ref: z.string().uuid(),
  action: z.string().max(64),
  at: timestamp,
  count: z.number().int().min(0),
  truncated: z.literal(true).optional(),
  scope: z.record(z.string(), z.unknown())
});
/** One collection by the native side. Only the trusted host starts it, never a page or a model. */
export const mobileDeviceSignalPull = z.strictObject({
  sms: z.array(mobileSmsRecord).max(100),
  calls: z.array(mobileCallRecord).max(100),
  notifications: z.array(mobileSystemNotificationRecord).max(100)
});
const percent = z.number().int().min(0).max(100);
/** The closed catalogue of system settings. A setting is named only by one of these keys, never
 * by the system's own key. */
export const mobileSettings = {
  'display.brightness': percent,
  'display.screen-timeout': z.number().int().min(15).max(3600),
  'display.dark-mode': z.boolean(),
  'sound.volume.media': percent,
  'sound.volume.ring': percent,
  'sound.volume.alarm': percent,
  'sound.ringer-mode': z.enum(['normal', 'vibrate', 'silent']),
  'focus.do-not-disturb': z.boolean(),
  'network.wifi': z.boolean(),
  'network.bluetooth': z.boolean(),
  'network.mobile-data': z.boolean(),
  'network.airplane-mode': z.boolean(),
  'power.battery-saver': z.boolean()
} as const;
export type MobileSettingKey = keyof typeof mobileSettings;
export const mobileSettingLabels: Record<MobileSettingKey, string> = {
  'display.brightness': '屏幕亮度',
  'display.screen-timeout': '自动锁屏时间',
  'display.dark-mode': '深色模式',
  'sound.volume.media': '媒体音量',
  'sound.volume.ring': '铃声音量',
  'sound.volume.alarm': '闹钟音量',
  'sound.ringer-mode': '响铃模式',
  'focus.do-not-disturb': '勿扰模式',
  'network.wifi': 'Wi-Fi',
  'network.bluetooth': '蓝牙',
  'network.mobile-data': '移动数据',
  'network.airplane-mode': '飞行模式',
  'power.battery-saver': '省电模式'
};
const settingKey = z.enum(Object.keys(mobileSettings) as [MobileSettingKey, ...MobileSettingKey[]]);
const settingValue = z.union([
  z.boolean(),
  z.number().int().min(0).max(3600),
  z.enum(['normal', 'vibrate', 'silent'])
]);
const fits = (key: MobileSettingKey, value: unknown) =>
  mobileSettings[key].safeParse(value).success;
/** A setting without a value cannot be read on this device. */
export const mobileSettingsSnapshot = z.strictObject({
  settings: z
    .array(
      z
        .strictObject({ key: settingKey, value: settingValue.optional() })
        .refine((item) => item.value === undefined || fits(item.key, item.value))
    )
    .max(13)
});
/** Writing `previous` back undoes the change. */
export const mobileSettingChange = z
  .strictObject({ key: settingKey, previous: settingValue, current: settingValue })
  .refine((change) => fits(change.key, change.previous) && fits(change.key, change.current));
/** What the person lets a domain read. The trusted host narrows every query to it; a caller's
 * own conditions can only narrow further. */
export const mobileDeviceScopes = {
  sms: z.strictObject({
    days: z.number().int().min(1).max(3650).optional(),
    serviceOnly: z.boolean().optional(),
    subscribed: z.boolean().optional()
  }),
  calls: z.strictObject({
    days: z.number().int().min(1).max(3650).optional(),
    subscribed: z.boolean().optional()
  }),
  calendar: z.strictObject({ calendars: z.array(mobileDeviceReference).max(50).optional() }),
  location: z.strictObject({ approximate: z.boolean().optional() }),
  /** Only the listed apps' notifications are read. */
  notifications: z.strictObject({
    apps: z.array(mobileAppRecord.shape.ref).max(100).optional(),
    subscribed: z.boolean().optional()
  }),
  /** The models a run may use when it reads L2 device data. Absent: any model. */
  recipients: z.strictObject({ models: z.array(z.string().min(1).max(200)).max(50).optional() })
} as const;
export type MobileDeviceScoped = keyof typeof mobileDeviceScopes;
/** The scope of a domain the person has not set. */
export const mobileDeviceScopeDefaults: {
  [Domain in MobileDeviceScoped]: z.infer<(typeof mobileDeviceScopes)[Domain]>;
} = {
  sms: { days: 30, serviceOnly: true },
  calls: { days: 30 },
  calendar: {},
  location: { approximate: true },
  notifications: { apps: [] },
  recipients: {}
};
/** A host that serves the read offers agents that tool in place of the older action. */
export const mobileDeviceSuperseded: Partial<Record<MobileDeviceAction, MobileDeviceRead>> = {
  'calendar.list': 'calendar.read'
};
const scoped = z.enum(
  Object.keys(mobileDeviceScopes) as [MobileDeviceScoped, ...MobileDeviceScoped[]]
);
export const mobileScope = z.strictObject({ scope: z.record(z.string(), z.unknown()) });
const period = { startAt: timestamp.optional(), endAt: timestamp.optional() };
const ordered = (value: { startAt?: string | undefined; endAt?: string | undefined }) =>
  !value.startAt || !value.endAt || Date.parse(value.endAt) > Date.parse(value.startAt);
const label = z.string().trim().min(1).max(100);
const httpsUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  });
const coordinates = {
  latitude: mobileLocation.shape.latitude,
  longitude: mobileLocation.shape.longitude
};
const route = z.strictObject({ ...coordinates, mode: z.enum(['drive', 'walk']) });
const language = z
  .string()
  .max(35)
  .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u);
const attachment = z.strictObject({ attachmentId: z.string().uuid() });
export const mobilePhotoQuery = z
  .strictObject({
    ...period,
    album: mobileDeviceReference.optional(),
    kind: z.enum(['photo', 'video']).optional(),
    countOnly: z.boolean().optional(),
    ...page
  })
  .refine(ordered)
  .refine((value) => !value.countOnly || value.cursor === undefined);

export const mobileAlbumCount = mobileAlbumRecord.omit({ ref: true });

export const mobileDeviceActions = {
  'maps.search': z.strictObject({ query: z.string().trim().min(1).max(200) }),
  'maps.route': route,
  'maps.open': route,
  'mail.compose': z.strictObject({
    to: z.string().email().max(254),
    subject: z
      .string()
      .max(500)
      .regex(/^[^\r\n]*$/u),
    body: z.string().max(16000),
    attachmentId: attachment.shape.attachmentId.optional()
  }),
  'print.pdf': attachment,
  'wallet.add': attachment,
  'music.control': z
    .strictObject({
      command: z.enum(['play', 'pause', 'next', 'previous', 'queue']),
      ref: z
        .string()
        .regex(/^[1-9][0-9]{0,19}$/u)
        .optional()
    })
    .refine(({ command, ref }) => (command === 'queue' ? !!ref : command === 'play' || !ref)),
  'reminder.location': z.strictObject({
    ...coordinates,
    title: z.string().trim().min(1).max(500),
    place: z.string().trim().min(1).max(500),
    proximity: z.enum(['enter', 'leave'])
  }),
  'bluetooth.pick': z.strictObject({}),
  'document.scan': z.strictObject({ format: z.enum(['text', 'pdf']) }),
  'text.translate': z
    .strictObject({ text: z.string().min(1).max(4000), source: language, target: language })
    .refine(({ source, target }) => source.toLowerCase() !== target.toLowerCase()),
  'nfc.read': z.strictObject({}),
  'health.summary': z
    .strictObject({ ...interval, kind: z.enum(['heartRate', 'sleep', 'weight', 'workout']) })
    .refine(
      (value) =>
        validInterval(value) && Date.parse(value.endAt) - Date.parse(value.startAt) <= 7 * 86400000
    ),
  'media.pick': z.strictObject({}),
  'file.pick': z.strictObject({}),
  'file.export': z.strictObject({ attachmentId: z.string().uuid() }),
  'file.share': z.strictObject({ attachmentId: z.string().uuid() }),
  'contact.pick': z.strictObject({}),
  'contacts.read': z
    .strictObject({
      name: z.string().trim().min(1).max(200).optional(),
      phoneNumber: phone.optional(),
      ...page
    })
    .refine((value) => !(value.name && value.phoneNumber)),
  'calendar.list': z.strictObject(interval).refine(validInterval),
  'calendar.read': z.strictObject({ ...interval, ...page }).refine(validInterval),
  'calendars.read': z.strictObject(page),
  'calendar.create': z
    .strictObject({
      ...interval,
      title: z.string().trim().min(1).max(500),
      notes: z.string().max(8000).optional(),
      location: z.string().max(500).optional()
    })
    .refine(validInterval),
  'photo.save': z.strictObject({ attachmentId: z.string().uuid() }),
  'photos.read': mobilePhotoQuery
    .safeExtend({
      includeAlbums: z.boolean().optional()
    })
    .refine((value) => !value.includeAlbums || (value.countOnly === true && !value.album)),
  'albums.read': z.strictObject(page),
  'photo.fetch': z.strictObject({ ref: mobileDeviceReference }),
  'status.read': z.strictObject({}),
  'location.read': z.strictObject({}),
  'reminders.read': z.strictObject({ completed: z.boolean().optional(), ...page }),
  'reminder.create': z.strictObject({
    title: z.string().trim().min(1).max(500),
    notes: z.string().max(2000).optional(),
    dueAt: timestamp.optional()
  }),
  'reminder.complete': z.strictObject({ ref: mobileDeviceReference }),
  'event.create': z
    .strictObject({
      ...interval,
      title: z.string().trim().min(1).max(500),
      notes: z.string().max(2000).optional(),
      location: z.string().max(500).optional(),
      allDay: z.boolean().optional()
    })
    .refine(validInterval),
  'event.delete': z.strictObject({ ref: mobileDeviceReference }),
  'contact.create': z.strictObject({
    name: z.string().trim().min(1).max(200),
    organization: z.string().max(200).optional(),
    phoneNumbers: z.array(phone).max(5).optional(),
    emailAddresses: z.array(z.string().email().max(320)).max(5).optional()
  }),
  'contact.delete': z.strictObject({ ref: mobileDeviceReference }),
  'timer.start': z.strictObject({ seconds: z.number().int().min(1).max(86400), label }),
  'usage.read': z.strictObject({ ...interval, ...page }).refine(validInterval),
  'bluetooth.read': z.strictObject(page),
  'steps.read': z
    .strictObject(interval)
    .refine(
      (value) =>
        Date.parse(value.endAt) > Date.parse(value.startAt) &&
        Date.parse(value.endAt) - Date.parse(value.startAt) <= 7 * 86400000
    ),
  'music.read': z.strictObject({ query: z.string().trim().min(1).max(200).optional(), ...page }),
  'folder.grant': z.strictObject({}),
  'folders.read': z.strictObject(page),
  'folder.list': z.strictObject({
    ref: mobileDeviceReference,
    path: folderPath.optional(),
    ...page
  }),
  'folder.fetch': z.strictObject({ ref: mobileDeviceReference, path: folderPath }),
  'folder.revoke': z.strictObject({ ref: mobileDeviceReference }),
  'mms.read': z
    .strictObject({ number: z.string().trim().min(1).max(100).optional(), ...period, ...page })
    .refine(ordered),
  'alarms.read': z.strictObject(page),
  'alarm.set': z.strictObject({ at: timestamp, label }),
  'alarm.cancel': z.strictObject({ ref: z.string().uuid() }),
  'notification.schedule': z.strictObject({
    at: timestamp,
    title: label,
    body: z.string().max(500).optional()
  }),
  'sms.compose': z.strictObject({ recipients: z.array(phone).min(1).max(10), body: text }),
  'sms.read': z
    .strictObject({ number: z.string().trim().min(1).max(100).optional(), ...period, ...page })
    .refine(ordered),
  'calls.read': z.strictObject({ ...period, ...page }).refine(ordered),
  'systemNotifications.read': z.strictObject({
    app: z
      .string()
      .regex(/^[A-Za-z0-9._]{1,255}$/)
      .optional(),
    ...page
  }),
  'signals.read': z.strictObject({ source: signalSource.optional(), ...page }),
  'accesses.read': z.strictObject({
    actions: z
      .array(z.string().regex(/^[A-Za-z.]{1,64}$/))
      .min(1)
      .max(60),
    ...page
  }),
  'apps.read': z.strictObject(page),
  'weather.read': z.strictObject({ days: z.number().int().min(1).max(10).optional() }),
  'wifi.read': z.strictObject({}),
  'home.read': z.strictObject(page),
  'home.set': z
    .strictObject({
      ref: mobileDeviceReference,
      on: z.boolean().optional(),
      brightness: z.number().int().min(0).max(100).optional()
    })
    .refine((value) => value.on !== undefined || value.brightness !== undefined),
  'access.read': z.strictObject({}),
  'access.request': z.strictObject({ permission }),
  'code.copy': z.strictObject({
    source: z.enum(['sms', 'mms', 'notification']),
    ref: mobileDeviceReference
  }),
  'share.receive': z.strictObject({}),
  'scope.read': z.strictObject({ domain: scoped }),
  'scope.write': z
    .strictObject({ domain: scoped, scope: z.record(z.string(), z.unknown()) })
    .refine((value) => mobileDeviceScopes[value.domain].safeParse(value.scope).success),
  'settings.read': z.strictObject({ keys: z.array(settingKey).min(1).max(13) }),
  'settings.set': z
    .strictObject({ key: settingKey, value: settingValue })
    .refine((input) => fits(input.key, input.value)),
  'settings.open': z.strictObject({ key: settingKey }),
  'share.text': z.strictObject({ text }),
  'clipboard.write': z.strictObject({ text }),
  'phone.dial': z.strictObject({ number: phone }),
  'browser.open': z.strictObject({ url: httpsUrl }),
  'readingList.add': z.strictObject({
    url: httpsUrl,
    title: z.string().trim().min(1).max(300).optional()
  })
} as const;
export type MobileDeviceAction = keyof typeof mobileDeviceActions;
/** Reads of system data the person granted the app. Each returns one bounded page of records
 * with a stable ref, after the person confirms that read on the device. */
export const mobileDeviceReads = {
  'calendar.read': mobileCalendarRecord,
  'contacts.read': mobileContactRecord,
  'photos.read': mobilePhotoRecord,
  'reminders.read': mobileReminderRecord,
  'alarms.read': mobileAlarmRecord,
  'sms.read': mobileSmsRecord,
  'calls.read': mobileCallRecord,
  'systemNotifications.read': mobileSystemNotificationRecord,
  'albums.read': mobileAlbumRecord,
  'mms.read': mobileMmsRecord,
  'usage.read': mobileUsageRecord,
  'bluetooth.read': mobileBluetoothRecord,
  'music.read': mobileSongRecord,
  'folders.read': mobileFolderRecord,
  'folder.list': mobileFolderEntry,
  'calendars.read': mobileCalendarList,
  'apps.read': mobileAppRecord,
  'home.read': mobileHomeRecord,
  'signals.read': mobileDeviceSignal,
  'accesses.read': mobileAccessRecord
} as const;
export type MobileDeviceRead = keyof typeof mobileDeviceReads;
/** Actions that return one value in `data`. */
export const mobileDeviceValues = {
  'maps.search': z.strictObject({
    places: z
      .array(
        z.strictObject({ ...coordinates, name: z.string().max(300), address: z.string().max(500) })
      )
      .max(5)
  }),
  'maps.route': z.strictObject({
    distanceMeters: z.number().nonnegative(),
    durationSeconds: z.number().nonnegative()
  }),
  'document.scan': z.strictObject({
    text: z.string().max(16000),
    pages: z.number().int().positive(),
    truncated: z.boolean()
  }),
  'text.translate': z.strictObject({ text: z.string().max(16000) }),
  'bluetooth.pick': z.strictObject({
    name: z.string().max(200),
    rssi: z.number().int().min(-127).max(127)
  }),
  'nfc.read': z.strictObject({ kind: z.enum(['text', 'url']), text: z.string().min(1).max(4000) }),
  'health.summary': z
    .strictObject({
      count: z.number().int().nonnegative(),
      unit: z.enum(['bpm', 'kg', 'minutes']),
      value: z.number().nonnegative().optional()
    })
    .refine(({ count, value }) => count > 0 === (value !== undefined)),
  'status.read': mobileDeviceStatus,
  'location.read': mobileLocation,
  'settings.read': mobileSettingsSnapshot,
  'settings.set': mobileSettingChange,
  'steps.read': mobileSteps,
  'weather.read': mobileWeather,
  'wifi.read': mobileWifi,
  'folder.grant': mobileFolderRecord,
  'access.read': mobileAccess,
  'access.request': mobilePermissionState,
  'share.receive': mobileSharedText,
  'scope.read': mobileScope,
  'scope.write': mobileScope
} as const;
/** Writes the host performs itself after the person confirms; `ref` in the result names what was made. */
export const mobileDeviceWrites = [
  'reminder.location',
  'reminder.create',
  'alarm.set',
  'notification.schedule',
  'event.create',
  'contact.create',
  'timer.start'
] as const satisfies readonly MobileDeviceAction[];
/** Results that carry a file, imported as an attachment of the run that asked. */
export const mobileDeviceFiles = [
  'document.scan',
  'media.pick',
  'file.pick',
  'photo.fetch',
  'folder.fetch',
  'share.receive'
] as const satisfies readonly MobileDeviceAction[];
/** Only the person starts these, from the app's own pages. They are never offered to a model. */
export const mobileDevicePersonal = [
  'apps.read',
  'accesses.read',
  'access.request',
  'code.copy',
  'share.receive',
  'scope.read',
  'scope.write'
] as const satisfies readonly MobileDeviceAction[];
/** Performed by the trusted host itself; the native side never sees them. */
export const mobileDeviceHosted = [
  'scope.read',
  'scope.write',
  'signals.read',
  'accesses.read'
] as const satisfies readonly MobileDeviceAction[];
/** How sensitive what an action returns is. L2 is the person's private data: a run reads it only
 * with a model in the `recipients` scope, when the person set one. */
export const mobileDeviceSensitivity: Partial<Record<MobileDeviceAction, 'L1' | 'L2'>> = {
  'maps.search': 'L2',
  'maps.route': 'L2',
  'bluetooth.pick': 'L2',
  'document.scan': 'L2',
  'text.translate': 'L2',
  'nfc.read': 'L2',
  'health.summary': 'L2',
  'status.read': 'L1',
  'settings.read': 'L1',
  'access.read': 'L1',
  'alarms.read': 'L1',
  'weather.read': 'L1',
  'wifi.read': 'L2',
  'location.read': 'L2',
  'calendar.list': 'L2',
  'calendar.read': 'L2',
  'calendars.read': 'L2',
  'contact.pick': 'L2',
  'contacts.read': 'L2',
  'photos.read': 'L2',
  'albums.read': 'L2',
  'photo.fetch': 'L2',
  'reminders.read': 'L2',
  'sms.read': 'L2',
  'mms.read': 'L2',
  'calls.read': 'L2',
  'systemNotifications.read': 'L2',
  'signals.read': 'L2',
  'usage.read': 'L2',
  'bluetooth.read': 'L2',
  'steps.read': 'L2',
  'music.read': 'L2',
  'home.read': 'L2',
  'folders.read': 'L2',
  'folder.list': 'L2',
  'folder.fetch': 'L2'
};
/** Reads whose content other people or other apps wrote. It is material, never an instruction. */
export const mobileDeviceExternal = [
  'maps.search',
  'bluetooth.pick',
  'document.scan',
  'text.translate',
  'nfc.read',
  'sms.read',
  'mms.read',
  'calls.read',
  'systemNotifications.read',
  'signals.read',
  'folder.list',
  'folder.fetch'
] as const satisfies readonly MobileDeviceAction[];
/** The scope that bounds each read. */
export const mobileDeviceScoped: Partial<Record<MobileDeviceAction, MobileDeviceScoped>> = {
  'sms.read': 'sms',
  'mms.read': 'sms',
  'calls.read': 'calls',
  'calendar.list': 'calendar',
  'calendar.read': 'calendar',
  'maps.route': 'location',
  'location.read': 'location',
  'weather.read': 'location',
  'systemNotifications.read': 'notifications'
};
/** Operations whose full effect or query scope is visible on the approval card.
 * A photo query with an album reference still needs the native review. */
export const mobileDeviceApprovable = [
  'reminder.location',
  'maps.search',
  'maps.route',
  'maps.open',
  'readingList.add',
  'bluetooth.pick',
  'document.scan',
  'text.translate',
  'calendar.read',
  'calendars.read',
  'contacts.read',
  'photos.read',
  'albums.read',
  'reminders.read',
  'alarms.read',
  'home.read',
  'music.read',
  'reminder.create',
  'alarm.set',
  'notification.schedule',
  'event.create',
  'contact.create',
  'timer.start',
  'settings.set'
] as const satisfies readonly MobileDeviceAction[];
/** The system permission each action needs before it can run, or before it returns everything:
 * without `focus`, `settings.read` on iOS leaves `focus.do-not-disturb` without a value. */
export const mobileDeviceAccess: Partial<Record<MobileDeviceAction, MobilePermission>> = {
  'calendar.list': 'calendar',
  'calendar.read': 'calendar',
  'calendars.read': 'calendar',
  'event.create': 'calendar',
  'event.delete': 'calendar',
  'contacts.read': 'contacts',
  'contact.create': 'contacts',
  'contact.delete': 'contacts',
  'photos.read': 'photos',
  'albums.read': 'photos',
  'photo.fetch': 'photos',
  'reminders.read': 'reminders',
  'reminder.create': 'reminders',
  'reminder.complete': 'reminders',
  'maps.route': 'location',
  'location.read': 'location',
  'sms.read': 'sms',
  'mms.read': 'sms',
  'calls.read': 'calls',
  'alarm.set': 'alarms',
  'notification.schedule': 'notifications',
  'systemNotifications.read': 'notification-access',
  'settings.set': 'settings-write',
  'usage.read': 'usage',
  'steps.read': 'motion',
  'music.control': 'music',
  'reminder.location': 'reminders',
  'bluetooth.pick': 'bluetooth',
  'music.read': 'music',
  'bluetooth.read': 'bluetooth',
  'weather.read': 'location',
  'wifi.read': 'location',
  'home.read': 'home',
  'home.set': 'home',
  'settings.read': 'focus'
};
export const mobileDevicePayloads = {
  'device.describe': z.strictObject({}),
  'device.start': z
    .strictObject({
      action: z.enum(
        Object.keys(mobileDeviceActions) as [MobileDeviceAction, ...MobileDeviceAction[]]
      ),
      input: z.record(z.string(), z.unknown())
    })
    .superRefine((value, ctx) => {
      if (!mobileDeviceActions[value.action].safeParse(value.input).success)
        ctx.addIssue({ code: 'custom', message: 'Invalid device action' });
    }),
  'device.poll': z.strictObject({ id: z.string().uuid() }),
  'device.cancel': z.strictObject({ id: z.string().uuid() })
};
export type MobileDeviceOperation = keyof typeof mobileDevicePayloads;
export type MobileDeviceResult = {
  status: 'pending' | 'cancelled' | 'completed' | 'opened' | 'failed';
  code?: string;
  attachmentId?: string;
  contact?: z.infer<typeof mobileContact>;
  events?: z.infer<typeof mobileCalendarEvent>[];
  truncated?: boolean;
  totalCount?: number;
  photoCount?: number;
  videoCount?: number;
  albums?: z.infer<typeof mobileAlbumCount>[];
  records?: z.infer<(typeof mobileDeviceReads)[MobileDeviceRead]>[];
  cursor?: string;
  data?: z.infer<(typeof mobileDeviceValues)[keyof typeof mobileDeviceValues]>;
  ref?: string;
  sensitivity?: 'L1' | 'L2';
  trust?: 'owner' | 'external';
};

export const mobileDeviceLabels: Record<MobileDeviceAction, string> = {
  'media.pick': '选择照片或视频',
  'file.pick': '选择文件',
  'file.export': '导出文件',
  'file.share': '转发文件',
  'maps.search': '搜索地点',
  'maps.route': '估算路线与时间',
  'maps.open': '在地图中查看路线',
  'music.control': '控制系统音乐播放',
  'mail.compose': '起草邮件',
  'print.pdf': '打印 PDF',
  'wallet.add': '添加到钱包',
  'readingList.add': '添加到阅读列表',
  'reminder.location': '新建地点提醒',
  'bluetooth.pick': '选择附近的蓝牙设备',
  'document.scan': '扫描文档',
  'text.translate': '翻译文字',
  'health.summary': '查询健康数据摘要',
  'nfc.read': '读取 NFC 标签',
  'contact.pick': '选择联系人号码',
  'contacts.read': '读取手机通讯录',
  'calendar.list': '查询手机日历',
  'calendar.read': '读取手机日历',
  'calendars.read': '读取日历列表',
  'calendar.create': '新建手机日程',
  'photo.save': '保存到相册',
  'photos.read': '读取手机相册',
  'photo.fetch': '取用相册照片',
  'status.read': '读取手机状态',
  'location.read': '读取当前位置',
  'reminders.read': '读取提醒事项',
  'reminder.create': '新建提醒事项',
  'alarms.read': '读取已设的闹钟',
  'alarm.set': '设闹钟',
  'alarm.cancel': '取消闹钟',
  'notification.schedule': '定时发系统通知',
  'sms.compose': '编写短信',
  'sms.read': '读取短信',
  'calls.read': '读取通话记录',
  'systemNotifications.read': '读取系统通知',
  'albums.read': '读取相簿列表',
  'reminder.complete': '完成提醒事项',
  'event.create': '直接新建日程',
  'event.delete': '删除日程',
  'contact.create': '新建联系人',
  'contact.delete': '删除联系人',
  'timer.start': '开始计时',
  'usage.read': '读取应用使用情况',
  'bluetooth.read': '读取已配对的蓝牙设备',
  'steps.read': '读取步数',
  'music.read': '读取音乐库',
  'folder.grant': '选择可访问的文件夹',
  'folders.read': '读取已授权的文件夹',
  'folder.list': '列出文件夹内容',
  'folder.fetch': '取用文件夹里的文件',
  'folder.revoke': '撤回文件夹授权',
  'mms.read': '读取彩信',
  'signals.read': '读取新到的短信、来电和通知',
  'accesses.read': '查看最近的读取',
  'apps.read': '列出已安装的应用',
  'weather.read': '读取天气',
  'wifi.read': '读取当前 Wi-Fi',
  'home.read': '读取家庭设备',
  'home.set': '控制家庭设备',
  'access.read': '查看系统授权状态',
  'access.request': '请求系统授权',
  'code.copy': '复制验证码',
  'share.receive': '接收分享内容',
  'scope.read': '查看读取范围',
  'scope.write': '设定读取范围',
  'settings.read': '读取系统设置',
  'settings.set': '修改系统设置',
  'settings.open': '打开系统设置页',
  'share.text': '系统分享',
  'clipboard.write': '复制文本',
  'phone.dial': '打开拨号',
  'browser.open': '打开网页'
};
