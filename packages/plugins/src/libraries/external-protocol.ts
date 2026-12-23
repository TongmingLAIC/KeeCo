import type {
  ExternalAgentActivity,
  ExternalAgentLibrary,
  ExternalAgentProvider,
  ExternalAgentSetup,
  ExternalAgentAvailability,
  NativeAgentSource,
  NativeAgentHistory,
  RunningAgentsSnapshot
} from '@keeco/contracts';
import type { ProjectActor as Actor } from '@keeco/session';
import type { RunRecord } from '@keeco/agent-runtime';
import type { NativeModelRequest, NativeModelResult } from '@keeco/agent-protocol';
type DirectoryProvider = import('zod').infer<
  typeof import('@keeco/contracts').externalAgentDirectoryProviderSchema
>;
import { z } from 'zod';

/** Task-scoped host ports. Peer arguments never select an account, session or entity ID. */
export const externalMemoryReadSchema = z.strictObject({
  scope: z.enum(['personal', 'project'])
});
export const externalMemoryWriteSchema = externalMemoryReadSchema.extend({
  text: z.string().max(65536),
  expectedRevision: z.number().int().nonnegative(),
  requestKey: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
});
export type ExternalMemoryRead = z.infer<typeof externalMemoryReadSchema>;
export type ExternalMemoryWrite = z.infer<typeof externalMemoryWriteSchema>;
export interface ExternalAgentMemoryPort {
  read(input: ExternalMemoryRead): Promise<unknown>;
  write(input: ExternalMemoryWrite): Promise<unknown>;
}
export type ExternalAgentMemoryFactory = (
  externalCallId: string,
  signal: AbortSignal
) => ExternalAgentMemoryPort;

export interface StoredExternalActivity {
  provider?: import('@keeco/contracts').ExternalAgentProvider;
  id: string;
  sessionId: string;
  externalCallId: string | null;
  runId?: string;
  revision: number;
  createdAt: string;
  value: ExternalAgentActivity;
}

export type ExternalCallState =
  'prepared' | 'dispatched' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export interface ExternalCall {
  id: string;
  ownerId: string;
  sessionId: string;
  runId: string;
  callId: string;
  digest: string;
  binding: string;
  state: ExternalCallState;
  threadId: string | null;
  turnId: string | null;
  output: string | null;
}
export interface ExternalAgentStore {
  saveActivity(
    sessionId: string,
    externalCallId: string | null,
    value: ExternalAgentActivity
  ): Promise<StoredExternalActivity>;
  activities(sessionId: string): Promise<StoredExternalActivity[]>;
  forProvider(provider: import('@keeco/contracts').ExternalAgentSelection): ExternalAgentStore;
  coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  forRun(runId: string): Promise<ExternalCall[]>;
  ownedTurns?(sessionId: string, threadId: string): Promise<string[]>;
  find(runId: string, callId: string): Promise<ExternalCall | null>;
  uncertain(ownerId: string, sessionId: string): Promise<ExternalCall[]>;
  insert(call: ExternalCall): Promise<void>;
  update(
    id: string,
    change: Partial<Pick<ExternalCall, 'state' | 'threadId' | 'turnId' | 'output'>>
  ): Promise<void>;
  thread(ownerId: string, sessionId: string, binding: string): Promise<string | null>;
  bindThread(ownerId: string, sessionId: string, binding: string, threadId: string): Promise<void>;
}

/** Protocol references only; business execution remains in the existing Run/Call ledger. */
export type ProjectGrantView = {
  id: string;
  provider: DirectoryProvider;
  path: string;
  state: 'pending' | 'active' | 'revoked';
  sessionId: string | null;
  projectId: string | null;
};
export interface ProjectAccess {
  id: string;
  path: string;
  projectId?: string;
  validate(): Promise<void>;
}
export interface ExternalFileApproval {
  /** Host-owned approval entity; external request IDs are kept separately. */
  id: string;
  externalCallId: string;
  provider: DirectoryProvider;
  requestId: string;
  toolCallId: string;
  operation: 'write' | 'edit';
  path: string;
  workspace: string;
  projectGrantId?: string;
  before: string | null;
  after: string;
}
export interface ExternalAgentAuthority {
  memory?(
    run: RunRecord,
    provider: 'codex' | 'claude-code',
    ownerId: string,
    authorize: () => Promise<void>
  ): ExternalAgentMemoryFactory;
  present?(run: RunRecord, activity: StoredExternalActivity): Promise<void>;
  modelAccess?(run: RunRecord, identifier: string): Promise<ExternalModelAccess>;
  nativeSession?(
    run: RunRecord,
    provider: string,
    project?: ProjectAccess
  ): Promise<string | undefined>;
  projectAccess?(run: RunRecord, provider: DirectoryProvider): Promise<ProjectAccess | undefined>;
  approveFile?(
    run: RunRecord,
    request: ExternalFileApproval,
    signal: AbortSignal
  ): Promise<boolean>;
  /** Resolve authoritative ownerId, verify current Run, binding and capability. */
  authorize(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    callId: string
  ): Promise<string>;
}
export interface ExternalModelAccess {
  identifier: string;
  protocol: 'anthropic.messages' | 'openai.chat';
  contextLength: number;
  maxOutputTokens: number;
  call(request: NativeModelRequest): Promise<NativeModelResult>;
}
export interface NativeRunningSession {
  externalRef: string;
  title: string;
  projectPath: string | null;
}
export interface NativeRunningObservation {
  provider: ExternalAgentProvider;
  state: RunningAgentsSnapshot['originalApps'][number]['state'];
  coverage?: 'local-sessions' | 'connected-instance';
  sessions: NativeRunningSession[];
}
export interface FrameworkSkill {
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
  pluginId?: string | null | undefined;
}
/** The host chooses the user profile and working directory. No client-supplied command or path. */
export interface SkillFramework {
  key: string;
  label: string;
  destination(project?: string): {
    base: string;
    directories: string[];
  };
  discover(project?: string): Promise<FrameworkSkill[]>;
}
export interface DesktopExternalAgentDiscovery {
  scanPending(): Promise<ExternalAgentAvailability[]>;
  scan(): Promise<ExternalAgentAvailability[]>;
  require(provider: ExternalAgentProvider): Promise<{ executable: string }>;
  configuration(provider: ExternalAgentProvider): Promise<{ executable: string } | null>;
  capabilityAvailability(id: string): { registered?: false; unavailableReason?: string };
}
export interface DesktopExternalAgentSetup {
  saveConnection(
    ownerId: string,
    provider: ExternalAgentProvider,
    input: {
      authMode: 'local' | 'oauth' | 'api-key' | 'keeco';
      model: string;
      baseUrl?: string | undefined;
      apiKey?: string | undefined;
    }
  ): Promise<ExternalAgentSetup>;
  save(
    ownerId: string,
    provider: ExternalAgentProvider,
    model: string
  ): Promise<ExternalAgentSetup>;
  view(ownerId: string, provider: ExternalAgentProvider): Promise<ExternalAgentSetup>;

  check(ownerId: string, provider: ExternalAgentProvider): Promise<ExternalAgentSetup>;

  start(ownerId: string, provider: ExternalAgentProvider): Promise<ExternalAgentSetup>;
  submitCode(
    ownerId: string,
    provider: ExternalAgentProvider,
    code: string
  ): Promise<ExternalAgentSetup>;
  cancel(ownerId: string, provider: ExternalAgentProvider): Promise<ExternalAgentSetup>;
  logout(ownerId: string, provider: ExternalAgentProvider): Promise<ExternalAgentSetup>;
  close(): Promise<void>;
}
export interface NativeAgentCatalogLinks {
  history(
    actor: Actor,
    sessionId: string,
    refresh?: boolean
  ): Promise<NativeAgentHistory | undefined>;
  freezeHistory(actor: Actor, sessionId: string): Promise<void>;
  initialize(): Promise<void>;
  sources(
    actor: Actor,
    kind: 'project' | 'session',
    ids: readonly string[]
  ): Promise<Record<string, NativeAgentSource>>;
  /** Only trusted, live protocol observations enter here; never arbitrary browser references. */
  linkObservedSession(
    actor: Actor,
    provider: ExternalAgentProvider,
    session: {
      externalRef: string;
      title: string;
      projectPath: string | null;
      updatedAt?: string | null;
    }
  ): Promise<string>;
}
export interface DesktopExternalAgentLibrary {
  history(
    provider: ExternalAgentProvider,
    ref: string,
    omitTurns?: readonly string[]
  ): Promise<NativeAgentHistory>;
  read(provider: ExternalAgentProvider): Promise<ExternalAgentLibrary>;
  close(): Promise<void>;
  /** Explicit read-only compatibility for Claude's local transcript format.
   * This is conversation content only; never a source for execution status. */
}
export interface ExternalProjectGrants {
  propose(
    ownerId: string,
    provider: DirectoryProvider,
    hostSelectedPath: string,
    sessionId?: string,
    projectId?: string
  ): Promise<ProjectGrantView>;
  findActive(
    ownerId: string,
    provider: DirectoryProvider,
    hostSelectedPath: string,
    scope: {
      sessionId?: string | undefined;
      projectId?: string | undefined;
    }
  ): Promise<ProjectGrantView | null>;
  view(ownerId: string, provider: DirectoryProvider, id: string): Promise<ProjectGrantView>;
  decide(
    ownerId: string,
    provider: DirectoryProvider,
    id: string,
    activate: boolean
  ): Promise<ProjectGrantView>;
  resolve(
    ownerId: string,
    provider: DirectoryProvider,
    id: string,
    sessionId: string,
    projectId?: string
  ): Promise<ProjectAccess>;
}
export interface NativeRunningAgents {
  close(): Promise<void>;
  read(provider: ExternalAgentProvider): Promise<NativeRunningObservation>;
}
