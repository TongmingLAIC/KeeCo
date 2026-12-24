import type {
  AgendaEvent,
  AgendaSource,
  AgendaEventChanges,
  AgendaRepeatRule
} from '@keeco/contracts';

export type Template = Pick<
  AgendaEvent,
  'title' | 'location' | 'description' | 'participants' | 'reminderMinutesBefore'
> & { startsAt: string; endsAt: string; timeZone: string };

export interface Segment {
  id: string;
  template: Template;
  rule: AgendaRepeatRule | null;
  /** The cut excludes the original slot, even if that occurrence was moved. */
  before?: string;
  monthDay: number;
}

export interface Series {
  segments: Segment[];
  revisionAt: string;
  materialized?: number;
  lastMutation?: { commandKey: string; digest: string; eventId: string };
}

export interface AgendaRow extends AgendaEvent {
  series?: Series;
  seriesSlot?: {
    segmentId: string;
    overrides?: Omit<AgendaEventChanges, 'repeat'>;
    cancelled?: boolean;
    detached?: boolean;
  };
}

export interface AgendaSeriesWrite {
  event: AgendaRow;
  previous: AgendaRow | null;
}

export interface AgendaWriteObservation {
  source: AgendaSource;
  /** null requires a genuinely new row; an existing event must never be resurrected. */
  event: AgendaEvent | null;
}

export function agendaWriteConflict() {
  return Object.assign(new Error('日程或来源已变化，请刷新后重试。'), {
    statusCode: 409,
    code: 'agenda_write_conflict',
    agendaPublicMessage: '日程或来源已变化，请刷新后重试。'
  });
}

export function assertAgendaWriteIdentity(event: AgendaEvent, observed: AgendaWriteObservation) {
  if (
    observed.source.id !== event.sourceId ||
    (observed.event &&
      (observed.event.id !== event.id ||
        observed.event.sourceId !== event.sourceId ||
        observed.event.externalId !== event.externalId))
  )
    throw agendaWriteConflict();
}

export interface AgendaStore {
  /** Actual store initialization probe; never performs business authorization or writes. */
  health?(): Promise<void>;
  coordinate<T>(accountId: string, action: () => Promise<T>): Promise<T>;
  projectId(accountId: string): Promise<string | null>;
  saveProjectId(accountId: string, projectId: string): Promise<void>;
  sources(accountId: string): Promise<AgendaSource[]>;
  saveSource(accountId: string, source: AgendaSource): Promise<void>;
  events(accountId: string): Promise<AgendaRow[]>;
  /** Read only the two named local calendar rows and their current sources in one snapshot. */
  personalEventPair?(
    ownerId: string,
    ids: readonly [string, string]
  ): Promise<{ events: AgendaEvent[]; sources: AgendaSource[] }>;
  /** Compare all affected rows and their source in one transaction. */
  saveSeriesEvents?(
    accountId: string,
    source: AgendaSource,
    writes: AgendaSeriesWrite[]
  ): Promise<void>;
  /** With an observation, compare source and complete prior event atomically at
   * the original write. A zero-row write is a conflict, never a successful save. */
  saveEvent(
    accountId: string,
    event: AgendaEvent,
    observed?: AgendaWriteObservation
  ): Promise<void>;
}
