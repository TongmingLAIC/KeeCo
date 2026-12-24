import type { AgendaRepeatRule } from './personal-agenda.js';

/** Current product scope. Older provider values below only describe persisted records. */
export const supportedAgendaProviders = ['feishu', 'tencent-meeting'] as const;
export type SupportedAgendaProvider = (typeof supportedAgendaProviders)[number];
export function isSupportedAgendaProvider(value: string): value is SupportedAgendaProvider {
  return supportedAgendaProviders.some((provider) => provider === value);
}
/** Provider IDs are external protocol names, never KeeCo entity identities. */
export const agendaProviders = [
  'keeco',
  'feishu',
  'tencent-meeting',
  'wecom',
  'dingtalk',
  'outlook',
  'google',
  'system-calendar'
] as const;
export type AgendaProvider = (typeof agendaProviders)[number];
export const agendaProviderLabels: Record<AgendaProvider, string> = {
  keeco: 'KeeCo 日程',
  feishu: '飞书会议',
  'tencent-meeting': '腾讯会议',
  wecom: '企业微信',
  dingtalk: '钉钉',
  outlook: 'Outlook',
  google: 'Google 日历',
  'system-calendar': '系统日历'
};
export type AgendaEvidenceKind = 'calendar' | 'notification' | 'manual';
export interface AgendaSource {
  id: string;
  provider: AgendaProvider;
  label: string;
  enabled: boolean;
  /** A parser alone is not a connected provider. */
  connection: 'manual' | 'connected' | 'disconnected' | 'error';
  createdAt: string;
  systemCalendarId?: string;
  providerCalendar?: { connectionId: string; calendarId: string };
  revision?: number;
  lastSyncedAt?: string;
  syncError?: string;
  syncErrorKind?: 'authorization' | 'network' | 'client' | 'provider';
}
export interface AgendaEvent {
  /** Original slot date, even when an individual occurrence moves. */
  recurrence?: { seriesId: string; occurrenceDate: string; rule: AgendaRepeatRule | null };
  /** One occurrence of a series that an external calendar keeps. */
  recurring?: true;
  personalMutation?: { commandKey: string; digest: string };
  location?: { name: string; address?: string };
  description?: string;
  /** Display names on a personal entry; these do not send attendee invitations. */
  participants?: string[];
  /** Undefined keeps the legacy five-minute reminder; null disables it. */
  reminderMinutesBefore?: number | null;
  /** IANA zone used when the event was written. Absent on provider rows that only store instants. */
  timeZone?: string;
  /** Canonical initial command payload; preserves idempotency without accepting changed intent. */
  commandPayloadDigest?: string;
  id: string;
  sourceId: string;
  externalId: string;
  title: string;
  startsAt: string | null;
  endsAt: string | null;
  joinUrl: string | null;
  /** Provider meeting number for native handoff; not a KeeCo entity ID. */
  meetingCode?: string;
  status: 'scheduled' | 'cancelled';
  evidence: AgendaEvidenceKind;
  allDay?: boolean;
  /** Date-only all-day boundaries; end is exclusive and must not shift with the viewing timezone. */
  calendarDates?: { start: string; end: string };
  calendarMissing?: boolean;
  observedAt: string;
  revisionAt: string;
  dismissedUntil: string | null;
  /** Reserved durably before creating the shared session, allowing crash-safe retry. */
  meetingBinding?: { sessionId: string; state: 'reserved' | 'ready' };
  /** OS launch acknowledgement only; never evidence of actual participation or recording. */
  launchRequestedAt?: string;
  /** Digest of an acknowledged reminder; exact duplicate observations may share that receipt. */
  nativeReminderKey?: string;
}
export interface AgendaCapabilities {
  manualCreate?: boolean;
  personalRecurrence?: boolean;
  externalSourcesAvailable?: boolean;
  installedCalendarSources?: boolean;
  available: boolean;
  version: string;
  meetingSession: boolean;
  nativeLaunch: boolean;
  feishuCalendar?: boolean;
  googleCalendar?: boolean;
  outlookCalendar?: boolean;
  dingtalkCalendar?: boolean;
  wecomCalendar?: boolean;
  tencentMeetingCalendar?: boolean;
  tencentMeetingCli?: boolean;
  textParsing?: boolean;
  nativeReminders?: 'unavailable' | 'ready' | 'failed';
}

/** A reviewable draft has no entity identity and does not create a meeting session. */
export interface AgendaTextDraft {
  provider: SupportedAgendaProvider | null;
  title: string;
  startsAt: string | null;
  endsAt: string | null;
  joinUrl: string | null;
}
export interface AgendaSnapshot {
  sources: AgendaSource[];
  events: AgendaEvent[];
}

export type AgendaCalendarReference =
  | { provider: 'system-calendar'; calendarId: string }
  | {
      provider: Exclude<AgendaProvider, 'system-calendar'>;
      connectionId: string;
      calendarId: string;
    };
export interface AgendaDiscoveredCalendar {
  reference: AgendaCalendarReference;
  title: string;
  accountLabel: string;
  sourceId?: string;
  enabled: boolean;
}
export interface AgendaDiscovery {
  calendars: AgendaDiscoveredCalendar[];
  providers: {
    provider: AgendaProvider;
    state: 'ready' | 'authorize' | 'configure' | 'unavailable' | 'failed';
  }[];
}
export interface AgendaBatchConnection {
  results: { reference: AgendaCalendarReference; sourceId?: string; error?: string }[];
}

/** A bounded snapshot from the trusted calendar owner, not a renderer notification API. */
export interface AgendaReminderBatch {
  accountId: string | null;
  reminders: {
    eventId: string;
    revision: string;
    title: string;
    startsAt: string | null;
    announce: boolean;
  }[];
}
export interface AgendaReminderReceipt {
  supported: boolean;
  /** Native `show` acknowledgements; never proof an OS banner was visible or the user read it. */
  shown: { eventId: string; revision: string }[];
  failed: { eventId: string; revision: string }[];
}
