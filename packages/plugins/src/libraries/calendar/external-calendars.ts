import type { AgendaEvent, AgendaSnapshot, ApplicationInvocation } from '@keeco/contracts';
import type { AgendaEventMutation, AgendaEventWriteReceipt } from './mutations.js';

export type AgendaPersonalState = Pick<
  AgendaEvent,
  'dismissedUntil' | 'meetingBinding' | 'launchRequestedAt' | 'nativeReminderKey'
>;

/** A refreshed read retains the originally captured installation pins. It expires
 * with its enclosing consumer and never reselects a newer installation revision. */
export type AgendaSnapshotConsumer<T> = (
  snapshot: AgendaSnapshot,
  revalidate: () => Promise<void>,
  readCurrent: AgendaSnapshotReader
) => Promise<T>;
export interface AgendaSnapshotReader {
  <T>(consume: AgendaSnapshotConsumer<T>): Promise<T>;
}

/** What a calendar shows about one event beyond its cached row. */
export interface AgendaRemoteDetail {
  participants?: string[];
  text: string;
}

/** Installed sources remain owned by their external applications. The host binds
 * this domain port to the original invocation, installation and encrypted cache.
 * A callback must retain all source read fences through its final disclosure. */
export interface ExternalAgendaCalendars {
  /** The trusted root owns write authorization and the original Run/Call ledger.
   * The observer records a reached effect boundary only; it grants no authority. */
  writeEvent(
    invocation: ApplicationInvocation,
    ownerId: string,
    sourceId: string,
    eventId: string,
    mutation: AgendaEventMutation,
    validate: () => Promise<void>,
    effectStarted: () => void
  ): Promise<AgendaEventWriteReceipt>;
  /** Personal metadata only, never a provider edit or a second session authority.
   * The expected state prevents a stale domain operation from overwriting another. */
  updateState(
    invocation: ApplicationInvocation,
    ownerId: string,
    sourceId: string,
    eventId: string,
    expected: AgendaPersonalState,
    changes: Partial<AgendaPersonalState>,
    validate?: () => Promise<void>
  ): Promise<void>;
  withSnapshot<T>(
    invocation: ApplicationInvocation,
    ownerId: string,
    /** Revalidate the same source pins and observed cache before a host handoff.
     * The validator expires when consumption returns; it does not grant writes. */
    consume: AgendaSnapshotConsumer<T>
  ): Promise<T>;
  sync(
    invocation: ApplicationInvocation,
    ownerId: string,
    sourceId: string,
    range: { from: string; to: string },
    /** Original domain lifetime/account check across provider awaits. */
    validate?: () => Promise<void>,
    /** An already observed event to read in detail; nothing returns when it left the range. */
    eventId?: string
  ): Promise<AgendaRemoteDetail | undefined>;
}
