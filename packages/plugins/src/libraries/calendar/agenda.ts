import type { MeetingLaunchReceipt, Principal, AuthorizationRequest } from '@keeco/contracts';
import type { AgendaRoutePort } from '@keeco/contracts/agenda-routes';
import type { PersonalDataOwner } from '@keeco/identity/portable';
import type { SessionStore, ProjectRepository } from '@keeco/session';
import type {
  PersonalCalendarPort,
  PersonalCalendars
} from '../../composition/slots/personal.connection.js';
import type { AgendaStore } from './store.js';
import type { ExternalAgendaCalendars } from './external-calendars.js';
export type { AgendaStore } from './store.js';

export interface AgendaMeetingPort {
  ensureProject(accountId: string): Promise<string>;
  assertProject(accountId: string, projectId: string): Promise<void>;
  ensureSession(
    accountId: string,
    session: { id: string; title: string; projectId: string }
  ): Promise<void>;
  assertSession(accountId: string, sessionId: string, projectId: string): Promise<void>;
  /** Trusted host, not an arbitrary renderer URL or shell bridge. */
  openExternal?: (url: string, meetingCode?: string) => Promise<MeetingLaunchReceipt | void>;
}

export interface AgendaMeetingHost {
  sessions: SessionStore;
  projects: Pick<ProjectRepository, 'create' | 'get' | 'sessionProjects'>;
  /** Fixed by the trusted composition; identical ID strings never merge owner kinds. */
  ownerKind: 'local-owner' | 'account';
  actor: (
    subjectId: string
  ) => Promise<(PersonalDataOwner & { tenantId: string; userId: string }) | null>;
  workspaceId: string;
  openExternal?: (url: string, meetingCode?: string) => Promise<MeetingLaunchReceipt | void>;
}
export type AgendaInvocation =
  | { kind: 'human'; principal: Exclude<Principal, { kind: 'agent-run' }> }
  | {
      kind: 'agent';
      principal: Extract<Principal, { kind: 'agent-run' }>;
      context: NonNullable<AuthorizationRequest['context']>;
      withCommitGuard<T>(action: () => Promise<T>): Promise<T>;
    }
  | { kind: 'background'; principal: Extract<Principal, { kind: 'local-owner' }> };

export interface AgendaServiceOptions {
  manualLocalOnly?: boolean;
  admission?<T>(
    invocation: AgendaInvocation,
    operation: string,
    args: readonly unknown[],
    action: () => Promise<T>
  ): Promise<T>;

  store: AgendaStore;
  externalCalendars?: ExternalAgendaCalendars;
  /** Host revalidates the authoritative account on every read and mutation. */
  validateAccount: (accountId: string) => Promise<void>;
  now?: () => Date;
  meeting?: AgendaMeetingPort;
  feishu?: PersonalCalendarPort;
  tencentMeeting?: PersonalCalendarPort;
  tencentCli?: PersonalCalendars['cli'];
  /** A tool-free temporary model conversation through the host's governed gateway. */
  parseText?: (
    accountId: string,
    prompt: string,
    requestId: string,
    signal: AbortSignal,
    revalidate: () => Promise<void>
  ) => Promise<string>;
}

export interface AgendaReadPort {
  personalEventPair: NonNullable<AgendaStore['personalEventPair']>;
  sessionMeeting(owner: string, sessionId: string): Promise<unknown>;
  project(owner: string): Promise<unknown>;
}
export interface AgendaAccess extends AgendaReadPort {
  forInvocation(invocation: AgendaInvocation): AgendaReadPort;
  routes(owner: string, invocation?: AgendaInvocation): Required<AgendaRoutePort>;
}
