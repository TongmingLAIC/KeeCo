import type { Context } from '@keeco/cordis';
import type { RunRecord, RunStore, RunToolEvidence } from '@keeco/agent-runtime';
import type { RunLedgerPort } from '@keeco/harness';
import type { personalDataOwnerRef } from '@keeco/identity/portable';
import type { permissionSource } from '@keeco/plugin-permissions';
import type { SessionAdmissionStore, SessionService, SessionStore } from '@keeco/session';
import type { SkillService } from '@keeco/skills';
import type { StorageEngine } from '@keeco/storage';
import type {
  MeetingActor,
  MeetingHostAuthority,
  SessionRecordAccess
} from '../../libraries/recordings.js';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { PluginRegistration } from '../mount.js';
export interface MeetingTaskHost {
  service: () => SessionService;
  admission: SessionAdmissionStore;
  runs: () => RunStore | undefined;
  workspaceId: string;
  ledger: () => Pick<RunLedgerPort, 'loadRunInputs' | 'loadCorrelations'>;
  ceiling: (actor: MeetingActor) => Promise<Record<string, unknown>>;
}
export type MeetingPermissions = {
  assertCall(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId?: string
  ): Promise<unknown>;
  identity(
    source: ReturnType<typeof permissionSource>
  ): Promise<Parameters<typeof personalDataOwnerRef>[0]>;
};
export type NativeGuard = (
  run: RunRecord,
  capability: string,
  input: Record<string, unknown>,
  native: import('@keeco/contracts').NativeToolDispatchReference | undefined
) => Promise<{ withCommitGuard<T>(action: () => Promise<T>): Promise<T> }>;

export interface SessionRecordHost extends MeetingHostAuthority {
  engine: StorageEngine;
  failAbandonedAnalysis?: boolean;
  tasks: MeetingTaskHost;
}
export interface SessionRecordBindings {
  tools: BuiltinToolContribution[];
  evidence: {
    meeting(run: RunRecord, evidence: RunToolEvidence, signal?: AbortSignal): Promise<void>;
  };
}
export interface SessionRecordProvider {
  register(host: SessionRecordHost & { skills?: SkillService }): PluginRegistration;
  current(context: Context): SessionRecordAccess | undefined;
  recover(engine: StorageEngine): Promise<void>;
  context(engine: StorageEngine, sessions: SessionStore): SessionRecordAccess['context'];
  bind(
    context: Context,
    permissions: MeetingPermissions,
    guard?: NativeGuard
  ): SessionRecordBindings;
  worker(permissions: MeetingPermissions): SessionRecordBindings & {
    open(
      host: SessionRecordHost
    ): Promise<{ dispose(): Promise<void>; recoverResearch(): Promise<unknown> }>;
  };
}
