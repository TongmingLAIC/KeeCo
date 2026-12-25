import { z } from 'zod';
import {
  MOBILE_ATTACHMENT_CHUNK_BYTES,
  MOBILE_ATTACHMENT_MAX_BYTES,
  mobileAttachmentPayloads
} from './mobile-attachments.js';
import { utf8ByteLength } from './utf8.js';
import { pluginComponentBindingSchema } from './plugin-definition.js';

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
const healthWindow = { ...interval, includeSources: z.literal(true).optional() };
const validHealthWindow = (value: { startAt: string; endAt: string }) => {
  const duration = Date.parse(value.endAt) - Date.parse(value.startAt);
  return duration > 0 && duration <= 7 * 86400000;
};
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
  durationSeconds: z.number().int().min(0).max(864000).optional()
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
  system: z.string().max(100)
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
  camera: '相机',
  microphone: '麦克风',
  speech: '语音识别',
  'app-alarms': 'KeeCo 闹钟与倒计时',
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
  'bluetooth-scan': '扫描附近的蓝牙设备',
  home: '家庭',
  focus: '专注模式'
} as const;
export type MobilePermission = keyof typeof mobilePermissions;
const permission = z.enum(
  Object.keys(mobilePermissions) as [MobilePermission, ...MobilePermission[]]
);
const minimumPermission = z.enum(['calendar', 'photos', 'contacts', 'location']);
export function mobileMinimumLevel(platform: string, item: string) {
  if (platform === 'ios' && (item === 'calendar' || item === 'photos')) return 'add';
  if (platform === 'android') {
    if (item === 'calendar' || item === 'contacts') return 'read';
    if (item === 'location') return 'approximate';
  }
  return undefined;
}
const expandablePermission = z
  .strictObject({
    permission: z.enum(['calendar', 'contacts', 'location']),
    from: z.enum(['read', 'write', 'approximate'])
  })
  .refine(({ permission, from }) => (permission === 'location') === (from === 'approximate'));
export const mobilePermissionState = z
  .strictObject({
    permission,
    state: z.enum(['granted', 'limited', 'denied', 'not-determined', 'unavailable']),
    canSelect: z.literal(true).optional(),
    canRequestMinimum: z.literal(true).optional(),
    canExpand: z.literal(true).optional(),
    limitedTo: z.enum(['add', 'read', 'write', 'approximate', 'images', 'videos']).optional()
  })
  .refine(({ state, permission, canSelect, canRequestMinimum, canExpand, limitedTo }) => {
    if (canExpand && !expandablePermission.safeParse({ permission, from: limitedTo }).success)
      return false;
    if (
      canRequestMinimum &&
      (state !== 'not-determined' || !minimumPermission.safeParse(permission).success)
    )
      return false;
    if (canSelect)
      return (
        !limitedTo && state === 'limited' && (permission === 'photos' || permission === 'contacts')
      );
    if (!limitedTo) return true;
    if (state !== 'limited') return false;
    switch (limitedTo) {
      case 'add':
        return permission === 'calendar' || permission === 'photos';
      case 'read':
      case 'write':
        return permission === 'calendar' || permission === 'contacts';
      case 'approximate':
        return permission === 'location';
      case 'images':
      case 'videos':
        return permission === 'photos';
    }
  });
export const mobileAccess = z.strictObject({ access: z.array(mobilePermissionState).max(18) });
/** Text shared on its own or alongside a selection of files. */
export const mobileSharedText = z.strictObject({ text });
export const MOBILE_SELECTION_MAX_FILES = 8;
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
/** Native diagnostics can contain paths or request data. Persist only known reason codes. */
export const mobileFailureCode = z.enum([
  'permission_denied',
  'foreground_required',
  'outside_scope',
  'device_busy',
  'device_operation_failed',
  'device_unavailable',
  'unsupported_os',
  'handler_unavailable',
  'picker_unavailable',
  'calendar_unavailable',
  'weather_unavailable',
  'data_unavailable',
  'target_changed',
  'alarm_changed',
  'alarm_time_unsupported',
  'alarm_unavailable',
  'schedule_expired',
  'notification_unavailable',
  'authentication_failed',
  'authentication_unavailable',
  'wifi_session_expired',
  'wifi_unavailable',
  'wifi_save_failed',
  'wifi_unverified',
  'wifi_join_failed',
  'bluetooth_scan_failed',
  'bluetooth_no_devices',
  'ble_battery_unavailable',
  'ble_connection_failed',
  'ble_session_expired',
  'bluetooth_off',
  'bluetooth_unavailable',
  'camera_denied',
  'camera_unavailable',
  'recording_failed',
  'recording_unavailable',
  'speech_unavailable',
  'steps_unavailable',
  'media_session_unavailable',
  'media_command_unavailable',
  'nfc_session_expired',
  'nfc_off',
  'nfc_not_writable',
  'nfc_capacity',
  'nfc_changed',
  'nfc_write_failed',
  'nfc_unverified',
  'nfc_timeout',
  'nfc_unavailable',
  'nfc_unsupported_record',
  'health_unavailable',
  'health_timeout',
  'health_too_many_records',
  'launcher_unavailable',
  'system_search_unavailable',
  'system_search_busy',
  'system_search_failed',
  'tile_unavailable',
  'share_unavailable',
  'share_failed',
  'provider_limit',
  'provider_session_expired',
  'provider_unavailable',
  'download_save_failed',
  'download_unavailable',
  'download_invalid_source',
  'download_schedule_failed',
  'download_limit',
  'job_session_expired',
  'screen_time_unavailable',
  'screen_time_session_expired',
  'screen_time_selection_empty',
  'screen_time_monitor_failed',
  'phone_app_unavailable',
  'message_app_unavailable',
  'write_unverified',
  'magnifier_session_expired',
  'magnifier_unavailable',
  'magnifier_in_use',
  'magnifier_change_failed',
  'policy_session_expired',
  'policy_unavailable',
  'policy_auth_required',
  'policy_unverified',
  'communication_session_expired',
  'carrier_unavailable',
  'carrier_storage_unavailable',
  'carrier_session_expired',
  'screening_unavailable',
  'screening_session_expired',
  'screening_conflict',
  'screening_limit',
  'installer_session_expired',
  'installer_unavailable',
  'installer_permission_required',
  'installer_invalid_apk',
  'installer_too_large',
  'installer_self',
  'installer_downgrade',
  'installer_signature_conflict',
  'installer_failed',
  'dialer_unavailable',
  'dialer_session_expired',
  'dialer_line_unavailable',
  'dialer_history_unavailable',
  'dialer_call_failed',
  'assistant_unavailable',
  'assistant_session_expired',
  'communication_signals_paused',
  'file_export_failed',
  'file_export_incomplete',
  'file_original_unavailable',
  'file_unavailable_or_too_large',
  'media_unavailable_or_too_large',
  'folder_unavailable',
  'folder_session_expired',
  'invalid_media',
  'invalid_pdf',
  'usb_unavailable',
  'invalid_pass', // Stored failures from retired operations must remain readable.
  'scan_too_large',
  'print_failed',
  'print_unavailable',
  'mail_failed',
  'mail_unavailable',
  'mail_attachment_unavailable',
  'maps_unavailable',
  'route_unavailable',
  'settings_panel_required',
  'sms_failed',
  'sms_unavailable'
]);
const printState = z.enum([
  'created',
  'queued',
  'started',
  'blocked',
  'completed',
  'failed',
  'cancelled',
  'unavailable'
]);
const downloadState = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'unavailable'
]);
export const mobileJobState = z.enum([...printState.options, 'running', 'cancel_requested']);
const jobRef = z.string().uuidv7();
export const mobileOperationReceipt = z.strictObject({
  requestId: z.string().uuid(),
  deviceId: z.string().uuid(),
  platform: z.enum(['ios', 'android', 'mobile']),
  component: pluginComponentBindingSchema,
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('manual') }),
    z.strictObject({
      kind: z.literal('run'),
      runId: z.string().uuid(),
      callId: z.string().optional(),
      approvedInKeeCo: z.boolean(),
      agentRead: z.literal(true).optional()
    })
  ]),
  status: z.enum(['cancelled', 'completed', 'opened', 'failed']),
  jobRef: jobRef.optional(),
  jobState: mobileJobState.optional(),
  failureCode: mobileFailureCode.optional()
});
export type MobileOperationReceipt = z.infer<typeof mobileOperationReceipt>;

export const mobileAccessRecord = z.strictObject({
  ref: z.string().uuid(),
  action: z.string().max(64),
  at: timestamp,
  count: z.number().int().min(0),
  truncated: z.literal(true).optional(),
  scope: z.record(z.string(), z.unknown()),
  receipt: mobileOperationReceipt.optional()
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
export const iosReadableSettings = [
  'display.brightness',
  'display.dark-mode',
  'sound.volume.media',
  'power.battery-saver',
  'focus.do-not-disturb'
] as const satisfies readonly MobileSettingKey[];

export const iosSettingActions = {
  'settings.read': z.strictObject({ keys: z.array(z.enum(iosReadableSettings)).min(1).max(13) }),
  'settings.set': z.strictObject({
    key: z.literal('display.brightness'),
    value: mobileSettings['display.brightness']
  })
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
const interruptionDetails = {
  filter: z.enum(['all', 'priority', 'alarms', 'none', 'unknown']).optional(),
  ownRule: z.enum(['active', 'inactive', 'disabled', 'unknown']).optional()
};
function validInterruptionDetails(item: {
  key: MobileSettingKey;
  filter?: string | undefined;
  ownRule?: string | undefined;
}) {
  return (
    item.key === 'focus.do-not-disturb' || (item.filter === undefined && item.ownRule === undefined)
  );
}
export const mobileSettingsSnapshot = z.strictObject({
  settings: z
    .array(
      z
        .strictObject({ key: settingKey, value: settingValue.optional(), ...interruptionDetails })
        .refine(validInterruptionDetails)
        .refine((item) => item.value === undefined || fits(item.key, item.value))
    )
    .max(13)
});
/** The effective value can depend on other rules even after an app changes its own. */
export const mobileSettingChange = z
  .strictObject({
    key: settingKey,
    previous: settingValue,
    current: settingValue,
    ...interruptionDetails
  })
  .refine(validInterruptionDetails)
  .refine((change) => fits(change.key, change.previous) && fits(change.key, change.current));
export const mobilePanelFeedback = z
  .strictObject({
    key: settingKey,
    previous: settingValue.optional(),
    current: settingValue,
    ...interruptionDetails
  })
  .refine(validInterruptionDetails)
  .refine(
    ({ key, previous, current }) =>
      fits(key, current) && (previous === undefined || fits(key, previous))
  );
const shareSelection = z.strictObject({ outcome: z.literal('selected') });
/** Old bridges and system sheets without a return channel omit this evidence. */
export const mobileHandoffFeedback = {
  'settings.open': mobilePanelFeedback,
  'file.share': shareSelection,
  'share.text': shareSelection,
  'tile.add': z.strictObject({ outcome: z.enum(['added', 'exists']) })
};
type HandoffFeedback = z.infer<(typeof mobileHandoffFeedback)[keyof typeof mobileHandoffFeedback]>;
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
  /** An explicitly saved empty object allows all models. An unset scope allows none. */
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
  recipients: { models: [] }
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
const additionalAttachments = attachment.shape.attachmentId
  .array()
  .min(1)
  .max(MOBILE_SELECTION_MAX_FILES - 1);
function distinctAttachments({
  attachmentId,
  additionalAttachmentIds = []
}: {
  attachmentId: string;
  additionalAttachmentIds?: string[] | undefined;
}) {
  const ids = [attachmentId, ...additionalAttachmentIds];
  return new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
}
export const mobileSingleMail = z.strictObject({
  to: z.string().email().max(254),
  subject: z
    .string()
    .max(500)
    .regex(/^[^\r\n]*$/u),
  body: z.string().max(16000),
  attachmentId: attachment.shape.attachmentId.optional()
});
const batchAttachments = attachment
  .extend({ additionalAttachmentIds: additionalAttachments.optional() })
  .refine(distinctAttachments);
const usbByte = z.number().int().min(0).max(255);
const usbDescriptor = z.strictObject({
  vendorId: z.number().int().min(0).max(65535),
  productId: z.number().int().min(0).max(65535),
  deviceClass: usbByte
});
export const mobileUsbDevice = usbDescriptor
  .extend({
    interfaces: z
      .array(z.strictObject({ interfaceClass: usbByte, subclass: usbByte, protocol: usbByte }))
      .max(32),
    interfacesTruncated: z.literal(true).optional()
  })
  .refine((device) => !device.interfacesTruncated || device.interfaces.length === 32);
export const mobileFileExportProgress = z
  .strictObject({
    exported: z.number().int().min(0).max(MOBILE_SELECTION_MAX_FILES),
    total: z.number().int().min(2).max(MOBILE_SELECTION_MAX_FILES)
  })
  .refine(({ exported, total }) => exported <= total);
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

const recording = z.strictObject({ seconds: z.number().int().min(1).max(60) });
const packageName = z
  .string()
  .max(255)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/u);
const speechText = z.string().trim().min(1).max(4000);
const timer = z.strictObject({ seconds: z.number().int().min(1).max(86400), label });
/** Prior receipts can be displayed without admitting the retired command. */
export const historicalDeviceAlarm = z.strictObject({ at: timestamp, label });
const alarmCancellation = z.strictObject({ ref: z.string().uuid() });
export const MOBILE_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;
// Persisted tool arguments must not carry credentials or signed query strings.
// The native transport independently checks the resolved addresses before connecting.
const publicDownload = z.strictObject({
  url: httpsUrl.refine((value) => {
    const match = /^https:\/\/([a-zA-Z0-9.-]{1,253})(?:\/[^?#\\\s\p{Cc}\p{Cf}]*)?$/u.exec(value);
    if (!match) return false;
    const labels = match[1]!.toLowerCase().split('.');
    const suffix = labels.at(-1)!;
    return (
      labels.length >= 2 &&
      /^[a-z]{2,63}$/u.test(suffix) &&
      !['local', 'localhost', 'internal', 'lan', 'home', 'arpa', 'invalid'].includes(suffix) &&
      labels.every(
        (label) =>
          !label.startsWith('xn--') && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)
      )
    );
  }),
  name: z
    .string()
    .min(1)
    .max(180)
    .regex(/^[^./\\\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]*$/u)
    .refine((name) => name === name.trim())
});
const jobsQuery = z.strictObject({ ref: jobRef.optional() });
const jobCancellation = z.strictObject({ ref: jobRef });
const dailyMinutes = z.number().int().min(1).max(1439);

export const personalDevicePlugins = {
  nfcTag: 'android-nfc',
  wifiSetup: 'android-wifi',
  wifiNetwork: 'ios-wifi',
  ble: 'android-bluetooth-le',
  magnifier: 'android-accessibility',
  devicePolicy: 'android-device-policy',
  phoneApp: 'android-phone',
  messageApp: 'android-messaging',
  carrier: 'ios-carrier-messaging',
  assistant: 'android-assistant',
  screenTime: 'ios-screen-time',
  screening: 'android-call-screening',
  installer: 'android-package-installer',
  dialer: 'ios-dialer'
} as const;
export type PersonalDeviceKind = keyof typeof personalDevicePlugins;
export type PersonalDeviceHost = (typeof personalDevicePlugins)[PersonalDeviceKind];
export const personalDeviceKinds = Object.keys(personalDevicePlugins) as PersonalDeviceKind[];

const screeningRef = z.string().regex(/^[A-Za-z0-9:._-]{8,96}$/);
const ruleNumber = z.string().regex(/^\+?[0-9]{3,15}$/);
const displayName = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
    .refine((value) => value.trim() === value);
const screeningRule = z.strictObject({
  ref: screeningRef,
  number: ruleNumber,
  label: displayName(32),
  decision: z.enum(['allow', 'silence', 'reject'])
});
const screeningState = z
  .strictObject({
    held: z.boolean(),
    rules: z.array(screeningRule).max(100),
    recent: z
      .array(
        screeningRule.pick({ ref: true, decision: true }).extend({ at: z.string().datetime() })
      )
      .max(20)
  })
  .refine(({ rules, recent }) => {
    const refs = new Map(rules.map((r) => [r.ref, r.decision]));
    return (
      refs.size === rules.length &&
      new Set(rules.map((r) => r.number)).size === rules.length &&
      recent.every((event) => refs.get(event.ref) === event.decision)
    );
  });
const installationRecord = z.strictObject({
  ref: jobRef,
  packageName: z
    .string()
    .max(255)
    .regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/),
  versionCode: z.string().regex(/^[0-9]{1,19}$/),
  createdAt: z.string().datetime(),
  state: z.enum(['queued', 'completed', 'failed', 'cancelled', 'unavailable'])
});
const cellularLine = z.strictObject({ ref: z.string().uuid(), label: displayName(80) });
const cellularHistory = z.strictObject({
  ref: z.string().uuid(),
  at: z.string().datetime(),
  number: ruleNumber.optional(),
  direction: z.enum(['incoming', 'outgoing']),
  status: z.enum(['connected', 'missed', 'answeredElsewhere', 'cancelled', 'unknown']),
  durationSeconds: z.number().int().min(0).max(31536000)
});
const uniqueRefs = (items: { ref: string }[]) =>
  new Set(items.map((item) => item.ref)).size === items.length;
const personalHandoffs = [
  'wifiSetup.settings',
  'magnifier.settings',
  'phoneApp.settings',
  'phoneApp.open',
  'messageApp.settings',
  'messageApp.open',
  'carrier.settings',
  'carrier.open',
  'assistant.settings',
  'screening.settings',
  'installer.settings',
  'dialer.settings',
  'dialer.call'
] as const;
export function isPersonalDeviceHandoff(
  action: MobileDeviceAction
): action is (typeof personalHandoffs)[number] {
  return (personalHandoffs as readonly MobileDeviceAction[]).includes(action);
}
export const personalDeviceChanges = [
  'nfcTag.write',
  'wifiSetup.settings',
  'wifiSetup.save',
  'wifiNetwork.join',
  'ble.battery',
  'magnifier.settings',
  'magnifier.set',
  'magnifier.reset',
  'devicePolicy.capture',
  'phoneApp.request',
  'phoneApp.settings',
  'phoneApp.open',
  'messageApp.request',
  'messageApp.settings',
  'messageApp.open',
  'carrier.settings',
  'carrier.open',
  'screening.request',
  'screening.settings',
  'screening.save',
  'screening.remove',
  'installer.settings',
  'installer.install',
  'dialer.settings',
  'dialer.call',
  'assistant.request',
  'assistant.settings',
  'screenTime.configure',
  'screenTime.stop'
] as const;
const eventCreation = z.strictObject({
  ...interval,
  title: z.string().trim().min(1).max(500),
  notes: z.string().max(2000).optional(),
  location: z.string().max(500).optional(),
  allDay: z.boolean().optional()
});
function validEventInterval(value: z.infer<typeof eventCreation>) {
  if (!validInterval(value)) return false;
  if (!value.allDay) return true;
  // Calendar dates are selected in the sender's offset, independently of the phone's time zone.
  const midnight = /T00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}:?\d{2})$/u;
  const days = Date.parse(value.endAt.slice(0, 10)) - Date.parse(value.startAt.slice(0, 10));
  return (
    midnight.test(value.startAt) && midnight.test(value.endAt) && days > 0 && days <= 31 * 86400000
  );
}
export const androidEventCreation = eventCreation.refine(validEventInterval);
const policyScope = z.enum(['device', 'work']);
export const mobileDraftDestinations = ['photo', 'photos', 'file'] as const;
export type MobileDraftDestination = (typeof mobileDraftDestinations)[number];
const launcherRequest = z.strictObject({ destination: z.enum(mobileDraftDestinations).optional() });
const searchPreference = z.strictObject({ enabled: z.boolean() });
export const contactQuery = z
  .strictObject({
    name: z.string().trim().min(1).max(200).optional(),
    phoneNumber: phone.optional(),
    ...page
  })
  .refine((value) => !(value.name && value.phoneNumber));
export const contactCard = z.strictObject({
  name: z.string().trim().min(1).max(200),
  organization: z.string().max(200).optional(),
  phoneNumbers: z.array(phone).max(5).optional(),
  emailAddresses: z.array(z.string().email().max(320)).max(5).optional()
});
export const contactChanges = {
  organization: z.string().trim().max(200).optional(),
  addPhoneNumber: phone.optional(),
  addEmailAddress: z.string().email().max(320).optional()
};

export const mobileDeviceActions = {
  'nfcTag.status': z.strictObject({}),
  'nfcTag.write': z.strictObject({}),
  'music.status': z.strictObject({}),
  'wifiSetup.status': z.strictObject({}),
  'wifiSetup.settings': z.strictObject({}),
  'wifiSetup.save': z.strictObject({}),
  'wifiNetwork.status': z.strictObject({}),
  'wifiNetwork.join': z.strictObject({}),
  'ble.status': z.strictObject({}),
  'ble.battery': z.strictObject({}),
  'magnifier.status': z.strictObject({}),
  'magnifier.settings': z.strictObject({}),
  'magnifier.set': z.strictObject({ scale: z.union([z.literal(2), z.literal(3), z.literal(4)]) }),
  'magnifier.reset': z.strictObject({}),
  'devicePolicy.status': z.strictObject({}),
  'devicePolicy.capture': z.strictObject({ scope: policyScope, blocked: z.boolean() }),
  'phoneApp.status': z.strictObject({}),
  'phoneApp.request': z.strictObject({}),
  'phoneApp.settings': z.strictObject({}),
  'phoneApp.open': z.strictObject({}),
  'messageApp.status': z.strictObject({}),
  'messageApp.request': z.strictObject({}),
  'messageApp.settings': z.strictObject({}),
  'messageApp.open': z.strictObject({}),
  'carrier.status': z.strictObject({}),
  'carrier.settings': z.strictObject({}),
  'carrier.open': z.strictObject({}),
  'screening.status': z.strictObject({}),
  'screening.request': z.strictObject({}),
  'screening.settings': z.strictObject({}),
  'screening.save': screeningRule.partial({ ref: true }),
  'screening.remove': z.strictObject({ ref: screeningRef }),
  'installer.status': z.strictObject({}),
  'installer.settings': z.strictObject({}),
  'installer.install': z.strictObject({}),
  'installer.jobs': jobsQuery,
  'dialer.status': z.strictObject({}),
  'dialer.settings': z.strictObject({}),
  'dialer.call': z.strictObject({
    number: z.string().regex(/^\+?[0-9]{7,15}$/),
    line: z.string().uuid().optional()
  }),
  'dialer.history': z.strictObject({}),
  'assistant.status': z.strictObject({}),
  'assistant.request': z.strictObject({}),
  'assistant.settings': z.strictObject({}),
  'assistant.take': z.strictObject({}),
  'screenTime.status': z.strictObject({}),
  'screenTime.configure': z.strictObject({ minutes: dailyMinutes }),
  'screenTime.stop': z.strictObject({}),
  'downloads.start': publicDownload,
  'downloads.list': jobsQuery,
  'downloads.cancel': jobCancellation,
  'print.jobs': jobsQuery,
  'print.cancel': jobCancellation,
  'downloads.save': attachment,
  'downloads.open': z.strictObject({}),
  'provider.publish': attachment,
  'provider.list': z.strictObject({}),
  'provider.remove': z.strictObject({ ref: z.string().uuid() }),
  'camera.capture': z.strictObject({ kind: z.enum(['photo', 'video']).optional() }),
  'audio.record': recording,
  'screen.record': recording,
  'speech.speak': z.strictObject({ text: speechText, language: language.optional() }),
  'speech.recognize': z.strictObject({ language: language.optional() }),
  'shortcut.run': z.strictObject({
    name: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[^\p{Cc}]+$/u),
    text: z.string().max(4000).optional()
  }),
  'focus.read': z.strictObject({}),
  'notifications.read': z.strictObject({}),
  'notification.cancel': z.strictObject({ ref: mobileDeviceReference }),
  'appAlarms.read': z.strictObject({}),
  'appAlarm.cancel': alarmCancellation,
  'note.create': z.strictObject({ title: z.string().trim().min(1).max(200), body: text }),
  'app.open': z.strictObject({ packageName }),
  'clock.alarm': z.strictObject({
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
    label
  }),
  'maps.lookup': z.strictObject({ query: z.string().trim().min(1).max(200) }),
  'steps.counter': z.strictObject({}),
  'usb.read': z.strictObject({}),
  'usb.pick': z.strictObject({}),
  'mediaSessions.read': z.strictObject({}),
  'media.control': z.strictObject({
    packageName,
    command: z.enum(['play', 'pause', 'next', 'previous'])
  }),
  'launcher.status': z.strictObject({}),
  'systemSearch.status': z.strictObject({}),
  'systemSearch.set': searchPreference,
  'shortcut.pin': launcherRequest,
  'widget.pin': z.strictObject({}),
  'tile.add': launcherRequest,
  'maps.search': z.strictObject({ query: z.string().trim().min(1).max(200) }),
  'maps.route': route,
  'maps.open': route,
  'mail.compose': mobileSingleMail
    .extend({ additionalAttachmentIds: additionalAttachments.optional() })
    .refine(
      ({ attachmentId, additionalAttachmentIds }) =>
        !additionalAttachmentIds ||
        (!!attachmentId && distinctAttachments({ attachmentId, additionalAttachmentIds }))
    ),
  'print.pdf': batchAttachments,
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
    chooseOnDevice: z.literal(true).optional(),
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
  'health.steps': z.strictObject(healthWindow).refine(validHealthWindow),
  'health.summary': z
    .strictObject({ ...healthWindow, kind: z.enum(['heartRate', 'sleep', 'weight', 'workout']) })
    .refine(validHealthWindow),
  'media.pick': z.strictObject({}),
  'file.pick': z.strictObject({}),
  'file.export': attachment,
  'files.export': attachment
    .extend({ additionalAttachmentIds: additionalAttachments })
    .refine(distinctAttachments),
  'file.share': batchAttachments,
  'contact.pick': z.strictObject({}),
  'contacts.read': contactQuery,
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
    chooseOnDevice: z.literal(true).optional(),
    title: z.string().trim().min(1).max(500),
    notes: z.string().max(2000).optional(),
    dueAt: timestamp.optional()
  }),
  'reminder.complete': z.strictObject({ ref: mobileDeviceReference }),
  'event.create': eventCreation
    .extend({ chooseOnDevice: z.literal(true).optional() })
    .refine(validEventInterval),
  'event.update': z
    .strictObject({
      ref: mobileDeviceReference,
      title: z.string().trim().min(1).max(500).optional(),
      startAt: timestamp.optional(),
      endAt: timestamp.optional(),
      location: z.string().max(500).optional(),
      notes: z.string().max(2000).optional()
    })
    .refine(({ startAt, endAt, title, location, notes }) =>
      startAt === undefined && endAt === undefined
        ? title !== undefined || location !== undefined || notes !== undefined
        : !!startAt && !!endAt && validInterval({ startAt, endAt })
    ),
  'event.delete': z.strictObject({ ref: mobileDeviceReference }),
  'contact.create': contactCard,
  'contact.update': z
    .strictObject({
      ref: mobileDeviceReference,
      ...contactChanges
    })
    .refine(
      ({ organization, addPhoneNumber, addEmailAddress }) =>
        organization !== undefined || !!addPhoneNumber || !!addEmailAddress
    ),
  'contact.delete': z.strictObject({ ref: mobileDeviceReference }),
  'timer.start': timer,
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
  'alarm.cancel': alarmCancellation,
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
      .max(128),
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
  'access.minimum': z.strictObject({ permission: minimumPermission }),
  'access.expand': expandablePermission,
  'access.select': z.strictObject({ permission: z.enum(['photos', 'contacts']) }),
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

/** Only the platform-specific installation can run. The shared key identifies its prior
 * authorization and historical receipts, never a substitute for the active installation. */
export const mobileDevicePluginOrigins = {
  'ios-calendar': 'calendar',
  'android-calendar': 'calendar',
  'ios-sms': 'sms',
  'android-sms': 'sms',
  'ios-contacts': 'contacts',
  'android-contacts': 'contacts',
  'ios-photos': 'photos',
  'android-photos': 'photos',
  'ios-location': 'location',
  'android-location': 'location',
  'ios-phone-settings': 'phone-settings',
  'android-phone-settings': 'phone-settings',
  'ios-music': 'music',
  'android-music': 'music',
  'ios-bluetooth': 'bluetooth',
  'android-bluetooth': 'bluetooth',
  'ios-scheduled-notifications': 'alarms',
  'android-alarms': 'alarms',
  'ios-device-actions': 'device-actions',
  'android-device-actions': 'device-actions',
  'ios-clipboard': 'device-actions',
  'android-clipboard': 'device-actions',
  'ios-dial': 'device-actions',
  'android-dial': 'device-actions',
  'ios-browser': 'device-actions',
  'android-browser': 'device-actions',
  'ios-mail': 'device-actions',
  'android-mail': 'device-actions',
  'ios-nfc-reader': 'device-actions',
  'android-nfc-reader': 'device-actions',
  'ios-wifi-info': 'device-actions',
  'android-wifi-info': 'device-actions',
  'ios-reading-list': 'device-actions',
  'ios-document-scanner': 'device-actions',
  'ios-translation': 'device-actions',
  'android-signals': 'device-actions'
} as const;

/** A shared installation may contain operations specific to one OS. A new native
 * capability cannot enable the other host's operations. */
export const mobileDeviceActionPlatforms: Partial<Record<MobileDeviceAction, 'ios' | 'android'>> = {
  'access.expand': 'android',
  'usb.pick': 'android',
  'alarms.read': 'android',
  'alarm.cancel': 'android',
  'timer.start': 'android',
  'bluetooth.read': 'android',
  'signals.read': 'android',
  'settings.open': 'android',
  'sms.read': 'android',
  'mms.read': 'android',
  'code.copy': 'android',
  'readingList.add': 'ios',
  'document.scan': 'ios',
  'text.translate': 'ios',
  'maps.search': 'ios',
  'maps.route': 'ios',
  'music.status': 'ios',
  'music.control': 'ios'
};
export const mobileFileOperationScopes = {
  'file.pick': 'selected-file',
  'media.pick': 'selected-file',
  'file.export': 'attachment',
  'files.export': 'attachment',
  'file.share': 'attachment',
  'provider.publish': 'attachment',
  'downloads.save': 'attachment',
  'downloads.start': 'public-download',
  'downloads.list': 'own-downloads',
  'downloads.cancel': 'own-download',
  'print.pdf': 'attachment',
  'print.jobs': 'own-print-jobs',
  'print.cancel': 'own-print-job',
  'folder.grant': 'selected-folder',
  'folders.read': 'folder-grants',
  'folder.list': 'granted-folder',
  'folder.fetch': 'granted-file',
  'folder.revoke': 'granted-folder',
  'share.text': 'shared-text',
  'share.receive': 'incoming-share'
} as const satisfies Partial<Record<MobileDeviceAction, string>>;
/** History and permission queries must not create more history. */
export const mobileTrackedActions = (
  Object.keys(mobileDeviceActions) as MobileDeviceAction[]
).filter(
  (action) =>
    ![
      'access.read',
      'accesses.read',
      'scope.read',
      'launcher.status',
      'systemSearch.status',
      'nfcTag.status',
      'wifiSetup.status',
      'wifiNetwork.status',
      'ble.status',
      'magnifier.status',
      'devicePolicy.status',
      'phoneApp.status',
      'messageApp.status',
      'carrier.status',
      'screening.status',
      'installer.status',
      'dialer.status',
      'screenTime.status',
      'assistant.status'
    ].includes(action)
);
export function permissionsForDeviceActions(
  actions: readonly MobileDeviceAction[],
  android: boolean,
  captureKind?: 'photo' | 'video'
) {
  const permissions = new Set<MobilePermission>();
  for (const action of actions) {
    if (android && (action === 'speech.recognize' || action === 'settings.read')) continue;
    if (!android && (action === 'settings.set' || action === 'wifi.read')) continue;
    if (android && action === 'bluetooth.pick') {
      permissions.add('bluetooth-scan');
      continue;
    }
    const required = mobileDeviceAccess[action];
    if (required) permissions.add(required);
    // The iOS camera records audio with video. Photos never request microphone access.
    if (action === 'camera.capture' && !android && captureKind !== 'photo')
      permissions.add('microphone');
    if (action === 'speech.recognize') permissions.add('speech');
    if (action === 'settings.set' && android) permissions.add('do-not-disturb');
  }
  return [...permissions];
}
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
const jobDetails = { ref: jobRef, name: z.string().min(1).max(180), createdAt: timestamp };
const jobCancelResult = z.strictObject({
  ref: jobRef,
  state: z.enum(['cancel_requested', 'cancelled'])
});
export const mobilePrintSubmission = z.strictObject({
  ref: jobRef,
  state: printState.extract(['queued', 'started', 'blocked', 'completed'])
});
const downloadBytes = z.number().int().min(0).max(MOBILE_DOWNLOAD_MAX_BYTES);
const downloadJob = z
  .strictObject({
    ...jobDetails,
    state: downloadState,
    receivedBytes: downloadBytes,
    totalBytes: downloadBytes.optional(),
    reason: z
      .enum(['network', 'http', 'too_large', 'storage', 'interrupted', 'invalid_source'])
      .optional()
  })
  .refine(
    (job) =>
      (job.totalBytes === undefined || job.receivedBytes <= job.totalBytes) &&
      (job.state !== 'completed' ||
        job.totalBytes === undefined ||
        job.receivedBytes === job.totalBytes) &&
      (job.reason === undefined || job.state === 'failed')
  );
const printJobs = z.strictObject({ ...jobDetails, state: printState });
const jobList = <T extends typeof downloadJob | typeof printJobs>(item: T) =>
  z.strictObject({
    jobs: z.array(item).max(50),
    truncated: z.boolean()
  });
const assistantStatus = z.strictObject({ held: z.boolean() });
const notificationAuthorization = z.enum([
  'notDetermined',
  'denied',
  'authorized',
  'provisional',
  'ephemeral',
  'unknown'
]);
const communicationGrant = z.enum([
  'contacts.read',
  'contacts.write',
  'camera',
  'microphone',
  'calls.read',
  'sms.read',
  'sms.send',
  'sms.receive',
  'mms.receive',
  'wapPush.receive',
  'images.read',
  'video.read',
  'audio.read',
  'storage.read',
  'visual.selected',
  'phone.call'
]);
const communicationStatus = z.strictObject({
  held: z.boolean(),
  notificationsEnabled: z.boolean(),
  additionalGrants: z
    .array(communicationGrant)
    .max(communicationGrant.options.length)
    .refine((grants) => new Set(grants).size === grants.length)
});
const phoneAppStatus = communicationStatus.extend({
  canCall: z.boolean(),
  fullScreenAllowed: z.boolean()
});
const messageAppStatus = communicationStatus.extend({ canRead: z.boolean(), canSend: z.boolean() });
const carrierStatus = z.strictObject({
  configured: z.boolean(),
  notification: notificationAuthorization,
  sms: z.boolean(),
  mms: z.boolean(),
  rcs: z.boolean()
});
const selectedCount = z.number().int().nonnegative();
const usageSelection = z
  .strictObject({
    apps: selectedCount,
    categories: selectedCount,
    domains: selectedCount
  })
  .refine((counts) => counts.apps + counts.categories + counts.domains > 0);
const inactiveScreenTime = z.strictObject({
  authorization: z.enum(['notDetermined', 'denied', 'approved']),
  notification: notificationAuthorization,
  monitoring: z.literal(false)
});
const activeScreenTime = z.strictObject({
  authorization: z.literal('approved'),
  notification: notificationAuthorization,
  monitoring: z.literal(true),
  minutes: dailyMinutes,
  selection: usageSelection,
  thresholdReached: z.boolean().optional()
});
const screenTimeStatus = z.discriminatedUnion('monitoring', [
  inactiveScreenTime
    .extend({ canStop: z.literal(true).optional() })
    .refine((value) => !value.canStop || value.authorization === 'notDetermined'),
  activeScreenTime
]);
const magnification = z
  .strictObject({
    connected: z.boolean(),
    scale: z.number().min(1).max(100),
    active: z.boolean(),
    controlled: z.boolean()
  })
  .refine((s) =>
    s.connected ? !s.controlled || s.active : !s.controlled && !s.active && s.scale === 1
  );
const capturePolicy = z
  .strictObject({
    scope: policyScope,
    captureBlocked: z.boolean(),
    captureEnforced: z.boolean()
  })
  .refine((s) => !s.captureBlocked || s.captureEnforced);
const wifiPath = z.strictObject({ connected: z.boolean().nullable(), canJoin: z.boolean() });
const playbackState = z.enum(['playing', 'paused', 'stopped', 'other', 'unknown']);
const healthOrigins = {
  sources: z
    .array(
      z
        .string()
        .min(1)
        .max(255)
        .refine(
          (source) =>
            source.trim() === source &&
            !/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(source)
        )
    )
    .min(1)
    .max(12)
    .refine((items) => new Set(items).size === items.length)
    .optional(),
  sourcesTruncated: z.literal(true).optional()
};
const originsWithValue = (data: {
  value?: number | undefined;
  sources?: string[] | undefined;
  sourcesTruncated?: true | undefined;
}) => data.value !== undefined || (!data.sources && !data.sourcesTruncated);
const playbackResult = z
  .strictObject({
    outcome: z.enum(['confirmed', 'submitted']),
    state: playbackState,
    trackChanged: z.literal(true).optional()
  })
  .refine((result) =>
    result.outcome === 'submitted'
      ? !result.trackChanged
      : result.trackChanged || result.state === 'playing' || result.state === 'paused'
  );

export function matchesPlaybackCommand(command: unknown, result: z.infer<typeof playbackResult>) {
  if (result.outcome === 'submitted') return true;
  if (command === 'next' || command === 'previous') return result.trackChanged === true;
  if (result.trackChanged) return false;
  return (
    (command === 'play' && result.state === 'playing') ||
    (command === 'pause' && result.state === 'paused')
  );
}
/** Actions that return one value in `data`. */
export const mobileDeviceValues = {
  'files.export': mobileFileExportProgress.refine(({ exported, total }) => exported === total),
  'launcher.status': z.strictObject({
    pinned: z
      .array(z.enum(['home', ...mobileDraftDestinations]))
      .max(4)
      .refine((keys) => new Set(keys).size === keys.length),
    widgets: z.number().int().nonnegative()
  }),
  'systemSearch.status': searchPreference
    .extend({ legacy: z.literal(true).optional() })
    .refine((value) => value.enabled || !value.legacy),
  'systemSearch.set': searchPreference,
  'music.status': z.strictObject({ state: playbackState }),
  'music.control': playbackResult,
  'media.control': playbackResult,
  'nfcTag.status': z.strictObject({ enabled: z.boolean() }),
  'nfcTag.write': z.strictObject({
    kind: z.enum(['text', 'url']),
    bytes: z.number().int().min(1).max(65535),
    replaced: z.boolean(),
    verified: z.literal(true)
  }),
  'wifiSetup.status': z
    .strictObject({ connected: z.boolean(), validated: z.boolean() })
    .refine((s) => !s.validated || s.connected),
  'wifiSetup.save': z.strictObject({
    outcome: z.enum(['saved', 'exists']),
    target: z.enum(['matched', 'different', 'unknown'])
  }),
  'wifiNetwork.status': wifiPath,
  'wifiNetwork.join': wifiPath
    .extend({
      canJoin: z.literal(true),
      result: z.enum(['submitted', 'verified', 'alreadyAssociated'])
    })
    .refine((s) => s.result !== 'verified' || s.connected === true),
  'ble.status': z.strictObject({
    enabled: z.boolean().nullable(),
    scanGranted: z.boolean(),
    connectGranted: z.boolean()
  }),
  'ble.battery': z.union([
    z.strictObject({ name: displayName(200), level: percent }),
    z.strictObject({ name: displayName(200), levels: z.array(percent).min(2).max(8) })
  ]),
  'magnifier.status': magnification,
  'magnifier.set': magnification.refine((s) => s.controlled && s.scale > 1),
  'magnifier.reset': magnification.refine((s) => s.connected && !s.active && s.scale === 1),
  'devicePolicy.status': capturePolicy,
  'devicePolicy.capture': capturePolicy,
  'phoneApp.status': phoneAppStatus,
  'phoneApp.request': phoneAppStatus.extend({ held: z.literal(true) }),
  'messageApp.status': messageAppStatus,
  'messageApp.request': messageAppStatus.extend({ held: z.literal(true) }),
  'carrier.status': carrierStatus,
  'screening.status': screeningState,
  'screening.request': screeningState.refine((state) => state.held),
  'screening.save': screeningState.refine((state) => state.held),
  'screening.remove': screeningState,
  'installer.status': z.strictObject({ allowed: z.boolean() }),
  'installer.install': z.strictObject({ ref: jobRef, state: z.literal('completed') }),
  'installer.jobs': z.strictObject({
    jobs: z.array(installationRecord).max(20).refine(uniqueRefs),
    truncated: z.boolean()
  }),
  'dialer.status': z.strictObject({
    lines: z.array(cellularLine).max(16).refine(uniqueRefs),
    truncated: z.boolean()
  }),
  'dialer.history': z.strictObject({
    calls: z.array(cellularHistory).max(50).refine(uniqueRefs),
    truncated: z.boolean()
  }),
  'assistant.status': assistantStatus,
  'assistant.request': z.strictObject({ held: z.literal(true) }),
  'assistant.take': z.discriminatedUnion('pending', [
    z.strictObject({ pending: z.literal(false) }),
    z.strictObject({
      pending: z.literal(true),
      text: z
        .string()
        .max(2000)
        .refine((value) => value.trim().length > 0)
        .optional()
    })
  ]),
  'screenTime.status': screenTimeStatus,
  'screenTime.configure': activeScreenTime,
  'screenTime.stop': inactiveScreenTime,
  'downloads.start': z.strictObject({
    ref: jobRef,
    state: downloadState.extract(['queued', 'running'])
  }),
  'downloads.list': jobList(downloadJob),
  'downloads.cancel': jobCancelResult,
  'print.jobs': jobList(printJobs),
  'print.cancel': jobCancelResult,
  'provider.list': z.strictObject({
    files: z
      .array(
        z.strictObject({
          ref: z.string().uuid(),
          name: z.string().min(1).max(255),
          sizeBytes: z
            .number()
            .int()
            .min(0)
            .max(16 * 1024 * 1024)
        })
      )
      .max(100),
    truncated: z.boolean()
  }),
  'speech.recognize': z.strictObject({ text: speechText }),
  'focus.read': z.strictObject({ focused: z.boolean().nullable() }),
  'notifications.read': z.strictObject({
    notifications: z
      .array(
        z.strictObject({
          ref: mobileDeviceReference,
          title: z.string().max(500),
          at: timestamp.optional()
        })
      )
      .max(100),
    truncated: z.boolean()
  }),
  'appAlarms.read': z.strictObject({
    alarms: mobileAlarmRecord.array().max(100),
    truncated: z.boolean()
  }),
  'steps.counter': z.strictObject({ steps: z.number().int().nonnegative() }),
  'usb.pick': z.strictObject({ device: mobileUsbDevice }),
  'usb.read': z.strictObject({
    devices: z.array(usbDescriptor).max(100),
    truncated: z.boolean()
  }),
  'mediaSessions.read': z.strictObject({
    sessions: z
      .array(
        z.strictObject({
          packageName,
          state: z.enum(['playing', 'paused', 'stopped', 'other'])
        })
      )
      .max(100),
    truncated: z.boolean()
  }),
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
  'health.steps': z
    .strictObject({
      unit: z.literal('steps'),
      value: z.number().int().nonnegative().optional(),
      ...healthOrigins
    })
    .refine(originsWithValue),
  'health.summary': z
    .strictObject({
      count: z.number().int().nonnegative(),
      unit: z.enum(['bpm', 'kg', 'minutes']),
      value: z.number().nonnegative().optional(),
      ...healthOrigins
    })
    .refine(({ count, value }) => count > 0 === (value !== undefined))
    .refine(originsWithValue),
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
  'access.minimum': mobilePermissionState,
  'access.expand': mobilePermissionState,
  'share.receive': mobileSharedText,
  'scope.read': mobileScope,
  'scope.write': mobileScope
} as const;
/** Writes the host performs itself after the person confirms; `ref` in the result identifies the affected record. */
export const mobileDeviceWrites = [
  'provider.publish',
  'reminder.location',
  'reminder.create',
  'notification.schedule',
  'event.create',
  'event.update',
  'contact.update',
  'contact.create'
] as const satisfies readonly MobileDeviceAction[];
/** Results that carry a file, imported as an attachment of the run that asked. */
export const mobileDeviceFiles = [
  'audio.record',
  'screen.record',
  'camera.capture',
  'document.scan',
  'media.pick',
  'file.pick',
  'photo.fetch',
  'folder.fetch',
  'share.receive'
] as const satisfies readonly MobileDeviceAction[];
export const mobileLauncherPersonal = [
  'launcher.status',
  'systemSearch.status',
  'systemSearch.set'
] as const satisfies readonly MobileDeviceAction[];
/** Only the person starts these, from the app's own pages. They are never offered to a model. */
export const mobileDevicePersonal = [
  ...mobileLauncherPersonal,
  ...personalDeviceChanges,
  'nfcTag.status',
  'wifiSetup.status',
  'wifiNetwork.status',
  'ble.status',
  'magnifier.status',
  'devicePolicy.status',
  'phoneApp.status',
  'messageApp.status',
  'carrier.status',
  'screening.status',
  'installer.status',
  'installer.jobs',
  'dialer.status',
  'dialer.history',
  'assistant.status',
  'assistant.take',
  'screenTime.status',
  'apps.read',
  'accesses.read',
  'access.request',
  'access.select',
  'access.minimum',
  'access.expand',
  'usb.pick',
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
/** Classify by the most sensitive field a result may carry, including focus and place names. */
export const mobileDeviceSensitivity: Partial<Record<MobileDeviceAction, 'L1' | 'L2'>> = {
  'print.jobs': 'L2',
  'downloads.list': 'L2',
  'file.pick': 'L2',
  'media.pick': 'L2',
  'provider.publish': 'L2',
  'provider.list': 'L2',
  'provider.remove': 'L2',
  'audio.record': 'L2',
  'screen.record': 'L2',
  'camera.capture': 'L2',
  'speech.recognize': 'L2',
  'notifications.read': 'L2',
  'steps.counter': 'L2',
  'mediaSessions.read': 'L2',
  'appAlarms.read': 'L2',
  'focus.read': 'L2',
  'usb.read': 'L2',
  'usb.pick': 'L2',
  'maps.search': 'L2',
  'maps.route': 'L2',
  'bluetooth.pick': 'L2',
  'document.scan': 'L2',
  'text.translate': 'L2',
  'nfc.read': 'L2',
  'health.summary': 'L2',
  'health.steps': 'L2',
  'status.read': 'L1',
  'settings.read': 'L2',
  'settings.set': 'L2',
  'settings.open': 'L2',
  'access.read': 'L1',
  'alarms.read': 'L1',
  'weather.read': 'L2',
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
  'music.status': 'L2',
  'music.control': 'L2',
  'media.control': 'L2',
  'music.read': 'L2',
  'home.read': 'L2',
  'folders.read': 'L2',
  'folder.list': 'L2',
  'folder.fetch': 'L2'
};
/** Reads whose content other people or other apps wrote. It is material, never an instruction. */
export const mobileDeviceExternal = [
  'print.jobs',
  'downloads.list',
  'file.pick',
  'media.pick',
  'provider.list',
  'audio.record',
  'screen.record',
  'camera.capture',
  'speech.recognize',
  'notifications.read',
  'mediaSessions.read',
  'maps.search',
  'bluetooth.pick',
  'document.scan',
  'text.translate',
  'nfc.read',
  'health.summary',
  'health.steps',
  'sms.read',
  'mms.read',
  'calls.read',
  'systemNotifications.read',
  'signals.read',
  'calendar.list',
  'calendar.read',
  'calendars.read',
  'contact.pick',
  'contacts.read',
  'photos.read',
  'albums.read',
  'photo.fetch',
  'reminders.read',
  'music.status',
  'music.control',
  'music.read',
  'media.control',
  'home.read',
  'bluetooth.read',
  'usb.read',
  'usb.pick',
  'wifi.read',
  'usage.read',
  'location.read',
  'weather.read',
  'maps.route',
  'folders.read',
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
/** Metadata and records that a bound agent may query under OS access.
 * A native reference, file contents and side effects need separate review. */
export const mobileAgentReads = {
  'calendar.read': '系统日历',
  'calendars.read': '系统日历',
  'contacts.read': '系统通讯录',
  'photos.read': '相册',
  'albums.read': '相册',
  'reminders.read': '提醒事项'
} as const satisfies Partial<Record<MobileDeviceRead, string>>;
export const mobileDevicePageSize = 50;

/** Operations whose full effect or query scope is visible on the approval card.
 * A photo query with an album reference still needs the native review. */
export const mobileDeviceApprovable = [
  'location.read',
  'weather.read',
  'print.jobs',
  'downloads.list',
  'camera.capture',
  'audio.record',
  'screen.record',
  'speech.recognize',
  'speech.speak',
  'focus.read',
  'notifications.read',
  'steps.counter',
  'usb.read',
  'mediaSessions.read',
  'clock.alarm',
  'maps.lookup',
  'note.create',
  'app.open',
  'downloads.open',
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
  'music.status',
  'reminder.create',
  'notification.schedule',
  'event.create',
  'contact.create',
  'timer.start',
  'settings.set'
] as const satisfies readonly MobileDeviceAction[];
/** The system permission each action needs before it can run, or before it returns everything:
 * without `focus`, `settings.read` on iOS leaves `focus.do-not-disturb` without a value. */
export const mobileDeviceAccess: Partial<Record<MobileDeviceAction, MobilePermission>> = {
  'camera.capture': 'camera',
  'audio.record': 'microphone',
  'speech.recognize': 'microphone',
  'steps.counter': 'motion',
  'appAlarms.read': 'app-alarms',
  'appAlarm.cancel': 'app-alarms',
  'focus.read': 'focus',
  'mediaSessions.read': 'notification-access',
  'media.control': 'notification-access',
  'calendar.list': 'calendar',
  'calendar.read': 'calendar',
  'calendars.read': 'calendar',
  'event.create': 'calendar',
  'event.update': 'calendar',
  'event.delete': 'calendar',
  'contacts.read': 'contacts',
  'contact.create': 'contacts',
  'contact.update': 'contacts',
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
  'notification.schedule': 'notifications',
  'systemNotifications.read': 'notification-access',
  'settings.set': 'settings-write',
  'usage.read': 'usage',
  'steps.read': 'motion',
  'music.status': 'music',
  'music.control': 'music',
  'reminder.location': 'reminders',
  'bluetooth.pick': 'bluetooth',
  'music.read': 'music',
  'bluetooth.read': 'bluetooth',
  'ble.battery': 'bluetooth',
  'weather.read': 'location',
  'wifi.read': 'location',
  'home.read': 'home',
  'home.set': 'home',
  'settings.read': 'focus'
};
export const mobileDeviceTarget = z.strictObject({
  ownerId: z.string().min(1).max(256),
  installationId: z.string().uuid()
});
export type MobileDeviceTarget = z.infer<typeof mobileDeviceTarget>;
const previewChunk = mobileAttachmentPayloads['attachment.append'].shape;
const fileDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const mobileDeviceFileRequest = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('read') }),
  z.strictObject({ mode: z.literal('open') }),
  z.strictObject({
    mode: z.literal('replace'),
    expectedDigest: fileDigest,
    text: z
      .string()
      .max(MOBILE_ATTACHMENT_CHUNK_BYTES)
      .refine(
        (text) =>
          !text.includes('\0') &&
          !/[\ud800-\udfff]/u.test(text) &&
          utf8ByteLength(text) <= MOBILE_ATTACHMENT_CHUNK_BYTES
      )
  })
]);
export type MobileDeviceFileRequest = z.infer<typeof mobileDeviceFileRequest>;
export const mobileDeviceImagePreview = mobileAttachmentPayloads['attachment.begin'].extend({
  mediaType: z.enum([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif'
  ]),
  offset: previewChunk.offset,
  nextOffset: previewChunk.offset,
  data: previewChunk.data,
  done: z.boolean()
});
export const mobileDeviceFileChunk = mobileDeviceImagePreview.extend({
  mediaType: mobileAttachmentPayloads['attachment.begin'].shape.mediaType.regex(
    /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu
  ),
  sizeBytes: z.number().int().min(0).max(MOBILE_ATTACHMENT_MAX_BYTES),
  data: z.union([previewChunk.data, z.literal('')]),
  digest: fileDigest,
  writable: z.boolean(),
  canOpen: z.boolean()
});
export const mobileDevicePayloads = {
  'device.describe': z.strictObject({}),
  'device.start': z
    .strictObject({
      action: z.enum(
        Object.keys(mobileDeviceActions) as [MobileDeviceAction, ...MobileDeviceAction[]]
      ),
      input: z.record(z.string(), z.unknown()),
      importCopy: z.literal(true).optional(),
      preview: z.literal(true).optional(),
      file: mobileDeviceFileRequest.optional(),
      target: mobileDeviceTarget.optional()
    })
    .superRefine((value, ctx) => {
      if (value.importCopy && value.action !== 'file.pick')
        ctx.addIssue({ code: 'custom', message: 'Invalid file import', path: ['importCopy'] });
      if (value.preview && value.action !== 'photo.fetch' && value.action !== 'folder.fetch')
        ctx.addIssue({ code: 'custom', message: 'Invalid image preview', path: ['preview'] });
      if (value.file && (value.action !== 'folder.fetch' || value.preview))
        ctx.addIssue({ code: 'custom', message: 'Invalid device file request', path: ['file'] });
      if (
        (
          [
            ...personalDeviceChanges,
            ...mobileLauncherPersonal,
            'usb.pick',
            'shortcut.pin',
            'widget.pin',
            'tile.add',
            'health.summary',
            'health.steps',
            'nfcTag.status',
            'wifiSetup.status',
            'wifiNetwork.status',
            'ble.status',
            'magnifier.status',
            'devicePolicy.status',
            'phoneApp.status',
            'messageApp.status',
            'carrier.status',
            'screening.status',
            'installer.jobs',
            'installer.status',
            'dialer.history',
            'dialer.status'
          ] as readonly MobileDeviceAction[]
        ).includes(value.action) &&
        !value.target
      )
        ctx.addIssue({ code: 'custom', message: 'device_target_required', path: ['target'] });
      if (!mobileDeviceActions[value.action].safeParse(value.input).success)
        ctx.addIssue({ code: 'custom', message: 'Invalid device action' });
    }),
  'device.poll': z.strictObject({ id: z.string().uuid(), offset: previewChunk.offset.optional() }),
  'device.cancel': z.strictObject({ id: z.string().uuid() })
};
export type MobileDeviceOperation = keyof typeof mobileDevicePayloads;
export type MobileDeviceResult = {
  status: 'pending' | 'cancelled' | 'completed' | 'opened' | 'failed';
  preview?: z.infer<typeof mobileDeviceImagePreview>;
  file?: z.infer<typeof mobileDeviceFileChunk>;
  digest?: string;
  code?: string;
  attachmentId?: string;
  attachmentIds?: string[];
  contact?: z.infer<typeof mobileContact>;
  events?: z.infer<typeof mobileCalendarEvent>[];
  truncated?: boolean;
  totalCount?: number;
  photoCount?: number;
  videoCount?: number;
  albums?: z.infer<typeof mobileAlbumCount>[];
  records?: z.infer<(typeof mobileDeviceReads)[MobileDeviceRead]>[];
  cursor?: string;
  data?:
    | z.infer<(typeof mobileDeviceValues)[keyof typeof mobileDeviceValues]>
    | z.infer<typeof mobilePrintSubmission>
    | HandoffFeedback;
  ref?: string;
  sensitivity?: 'L1' | 'L2';
  trust?: 'owner' | 'external';
};

export const mobileDeviceLabels: Record<MobileDeviceAction, string> = {
  'wifiSetup.status': '检查默认网络',
  'wifiSetup.settings': '打开 Wi-Fi 选择面板',
  'wifiSetup.save': '添加 Wi-Fi 网络',
  'wifiNetwork.status': '检查无线局域网状态',
  'wifiNetwork.join': '临时加入 Wi-Fi',
  'ble.status': '核对低功耗蓝牙状态',
  'ble.battery': '读取蓝牙设备电量',
  'magnifier.status': '核对系统放大状态',
  'magnifier.settings': '管理屏幕放大服务',
  'magnifier.set': '放大本机屏幕',
  'magnifier.reset': '还原本机屏幕',
  'devicePolicy.status': '核对屏幕捕获策略',
  'devicePolicy.capture': '调整屏幕捕获限制',
  'phoneApp.status': '核对默认电话状态',
  'phoneApp.request': '设为默认电话',
  'phoneApp.settings': '管理默认电话应用',
  'phoneApp.open': '打开电话拨号盘',
  'messageApp.status': '核对默认短信状态',
  'messageApp.request': '设为默认短信',
  'messageApp.settings': '管理默认短信应用',
  'messageApp.open': '打开系统短信收件箱',
  'carrier.status': '核对运营商信息状态',
  'carrier.settings': '管理默认运营商信息应用',
  'carrier.open': '打开运营商信息收件箱',
  'screening.status': '查看来电筛选状态',
  'screening.request': '启用来电筛选',
  'screening.settings': '管理来电筛选应用',
  'screening.save': '保存来电规则',
  'screening.remove': '移除来电规则',
  'installer.status': '查看安装来源权限',
  'installer.settings': '管理安装来源权限',
  'installer.install': '选择并安装 APK',
  'installer.jobs': '查看安装记录',
  'dialer.status': '查看蜂窝线路',
  'dialer.settings': '管理默认拨号应用',
  'dialer.call': '使用蜂窝线路拨号',
  'dialer.history': '查看近期蜂窝通话',
  'assistant.status': '查看默认数字助理',
  'assistant.request': '设为默认助理',
  'assistant.settings': '打开默认助理设置',
  'assistant.take': '接收系统助手提问',
  'screenTime.status': '查看每日使用提醒',
  'screenTime.configure': '设置每日使用提醒',
  'screenTime.stop': '停用每日使用提醒',
  'audio.record': '录制音频',
  'screen.record': '录制屏幕',
  'camera.capture': '使用相机拍摄',
  'speech.speak': '朗读文字',
  'speech.recognize': '识别语音',
  'shortcut.run': '打开指定快捷指令',
  'focus.read': '查看专注状态',
  'notifications.read': '查看 KeeCo 通知',
  'notification.cancel': '取消指定的 KeeCo 通知',
  'appAlarms.read': '查看 KeeCo 闹钟与倒计时',
  'appAlarm.cancel': '取消 KeeCo 闹钟或倒计时',
  'note.create': '打开笔记应用新建笔记',
  'app.open': '打开指定应用',
  'clock.alarm': '设置系统闹钟',
  'maps.lookup': '在地图应用中搜索',
  'steps.counter': '读取开机累计步数',
  'usb.read': '查看 USB 外设',
  'usb.pick': '选择 USB 外设',
  'mediaSessions.read': '查看活跃媒体会话',
  'media.control': '控制指定应用的播放',
  'launcher.status': '查看已固定的 KeeCo 入口',
  'systemSearch.status': '查看系统搜索入口偏好',
  'systemSearch.set': '管理 KeeCo 系统搜索入口',
  'shortcut.pin': '添加 KeeCo 桌面快捷方式',
  'widget.pin': '添加 KeeCo 桌面小组件',
  'tile.add': '添加 KeeCo 快捷设置磁贴',
  'media.pick': '选择照片或视频',
  'file.pick': '选择文件',
  'file.export': '导出文件',
  'files.export': '批量导出附件',
  'file.share': '转发文件',
  'provider.publish': '向系统文件选择器临时提供附件',
  'provider.list': '查看临时提供的文件',
  'provider.remove': '撤回临时文件',
  'downloads.start': '从公开链接下载文件',
  'downloads.list': '查看 KeeCo 下载任务',
  'downloads.cancel': '取消指定下载',
  'print.jobs': '查看 KeeCo 打印任务',
  'print.cancel': '取消指定打印任务',
  'downloads.save': '保存附件到系统下载目录',
  'downloads.open': '打开系统下载目录',
  'maps.search': '搜索地点',
  'maps.route': '估算路线与时间',
  'maps.open': '在地图中查看路线',
  'nfcTag.status': '检查 NFC 状态',
  'nfcTag.write': '写入 NFC 标签',
  'music.status': '检查系统音乐播放状态',
  'music.control': '控制系统音乐播放',
  'mail.compose': '起草邮件',
  'print.pdf': '打印 PDF',
  'readingList.add': '添加到阅读列表',
  'reminder.location': '新建地点提醒',
  'bluetooth.pick': '选择附近的蓝牙设备',
  'document.scan': '扫描文档',
  'text.translate': '翻译文字',
  'health.summary': '查询健康数据摘要',
  'health.steps': '查询健康步数',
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
  'alarms.read': '查看已有的 KeeCo 闹钟',
  'alarm.cancel': '取消已有的 KeeCo 闹钟',
  'notification.schedule': '定时发系统通知',
  'sms.compose': '编写短信',
  'sms.read': '读取短信',
  'calls.read': '读取通话记录',
  'systemNotifications.read': '读取系统通知',
  'albums.read': '读取相簿列表',
  'reminder.complete': '完成提醒事项',
  'event.create': '直接新建日程',
  'event.update': '修改日程',
  'event.delete': '删除日程',
  'contact.create': '新建联系人',
  'contact.update': '更新联系人',
  'contact.delete': '删除联系人',
  'timer.start': '启动系统计时器',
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
  'accesses.read': '查看最近访问',
  'apps.read': '列出已安装的应用',
  'weather.read': '读取天气',
  'wifi.read': '读取当前 Wi-Fi',
  'home.read': '读取家庭设备',
  'home.set': '控制家庭设备',
  'access.read': '查看系统授权状态',
  'access.request': '请求系统授权',
  'access.select': '调整部分授权',
  'access.minimum': '按需申请系统授权',
  'access.expand': '扩大系统授权范围',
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

type Reading<K extends keyof typeof mobileDeviceValues> = ReturnType<
  (typeof mobileDeviceValues)[K]['parse']
>;
export interface MobileReceiptFacts {
  hasReading?: boolean;
  sourceCount?: number;
  sourcesTruncated?: boolean;
  feedback?: Reading<'settings.set'>;
  playback?: Reading<'media.control'>;
  captureEnforced?: Reading<'devicePolicy.capture'>['captureEnforced'];
  actualScale?: number;
  tagWrite?: Reading<'nfcTag.write'>;
  wifiSave?: Reading<'wifiSetup.save'>['outcome'];
  wifiTarget?: Reading<'wifiSetup.save'>['target'];
  wifiJoin?: Reading<'wifiNetwork.join'>['result'];
}
