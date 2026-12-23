import type { RunRecord } from '@keeco/agent-runtime';
import type {
  AgendaReminderBatch,
  AgendaReminderReceipt,
  AgendaEvent,
  AgendaSource,
  NativeToolDispatchReference,
  PlanReadDispatchReference
} from '@keeco/contracts';
import type { Context } from '@keeco/cordis';
import type { ResourceEvaluator } from '@keeco/identity';
import type { StorageEngine } from '@keeco/storage';
import type {
  AgendaMeetingPort,
  AgendaMeetingHost,
  AgendaServiceOptions,
  AgendaStore,
  AgendaAccess,
  AgendaInvocation
} from '../../libraries/calendar/agenda.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { PluginRegistration } from '../mount.js';
import type { PersonalCalendars } from './personal.connection.js';
export interface AgendaToolOwner {
  ownerId: string;
  invocation: Extract<AgendaInvocation, { kind: 'background' }>;
  /** Whether the task may read the calendar without asking. */
  readable: boolean;
}

export interface ScheduleProvider {
  current(context: Context): AgendaAccess | undefined;
  store(engine: StorageEngine, options?: { personalCalendar?: boolean }): AgendaStore;
  register(
    options: AgendaServiceOptions & {
      calendarConnections?: ReadonlyMap<string, PersonalCalendars>;
      evaluator?: ResourceEvaluator;
      reminders?: {
        account: () => Promise<string | null>;
        sync: (batch: AgendaReminderBatch) => Promise<AgendaReminderReceipt>;
      };
      backgroundInvocation?: () => Promise<AgendaInvocation>;
      calendarAccount?: () => Promise<string | null>;
    }
  ): PluginRegistration;
  sessions(host: AgendaMeetingHost): AgendaMeetingPort;
  overlaps(
    snapshot: { events: AgendaEvent[]; sources: AgendaSource[] },
    ids: readonly string[]
  ): { matchedIds: string[]; overlaps: AgendaEvent[] };
  tools(
    context: Context,
    authorize: (
      run: RunRecord,
      capability: string,
      input: Record<string, unknown>,
      callId: string,
      reference?: NativeToolDispatchReference | PlanReadDispatchReference
    ) => Promise<{ ownerId: string; invocation: Extract<AgendaInvocation, { kind: 'agent' }> }>,
    ownerOf: (run: RunRecord) => Promise<AgendaToolOwner>
  ): BuiltinToolContribution[];
}
