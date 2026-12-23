import type { Context } from '@keeco/cordis';
import type {
  DeleteScopedMemory,
  MemoryDocumentView,
  MemoryScopeRef,
  SaveMemoryDocument,
  DiscoveredMcpService
} from '@keeco/contracts';
import type { HostRoute, RouteError } from '@keeco/contracts/host-route';
import type { ContextPolicyService } from '@keeco/harness';
import type {
  StandardActor,
  StandardPluginService,
  StandardResourceContext
} from '@keeco/plugin-platform';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type {
  MemoryStartStage,
  MemoryServerStatus,
  LibraryAccess
} from '../../libraries/memory-status.js';
import type { SkillCatalogSession } from './skill.provider.js';
import type { Experience, ExperienceAction } from '../../libraries/memory-experience.js';
/** The caller's memory, already bound to the caller's authenticated identity. */
export interface MemoryRoutePort {
  scopes(): Promise<unknown>;
  document(scope: MemoryScopeRef): Promise<MemoryDocumentView>;
  saveDocument(input: SaveMemoryDocument): Promise<unknown>;
  forget(input: DeleteScopedMemory): Promise<unknown>;
  history(scope: MemoryScopeRef): Promise<unknown>;
  historyIndex(
    scope: MemoryScopeRef,
    page: { beforeRevision?: number; limit?: number }
  ): Promise<unknown>;
  historyVersion(scope: MemoryScopeRef, revision: number): Promise<unknown>;
}

export interface MemoryRouteContext {
  readonly memory: MemoryRoutePort;
  /** The active selection policy, absent while the host has none. */
  selection(): Pick<ContextPolicyService, 'select'> | undefined;
}

export type MemoryTargetRecord = {
  installation: string;
  tenant: string;
  subject: string;
  url: string;
  requires_auth: number;
  serve_local: number;
  client_installation: string | null;
};
export type ExistingMemoryClient = (
  actor: StandardActor,
  installation: string,
  url: string
) => Promise<string>;
export type MemoryListenerScan = () => Promise<{
  listeners: DiscoveredMcpService[];
  scanFailed: boolean;
}>;
export type MemoryTarget = {
  serverControl: {
    read(ownerId: string): Promise<
      | {
          enabled: boolean;
          revision: number;
        }
      | undefined
    >;
    initialize(ownerId: string, enabled: boolean): Promise<void>;
    set(ownerId: string, enabled: boolean): Promise<void>;
    sharingGuard(ownerId: string, revision: number): SqliteStatement;
  };
  restore: (
    actor: StandardActor,
    installation: string,
    existingClient: ExistingMemoryClient
  ) => Promise<MemoryTargetRecord | undefined>;
  selected(actor: StandardActor): MemoryTargetRecord | undefined;
  select(
    actor: StandardActor,
    installation: string,
    scan: MemoryListenerScan,
    existingClient: ExistingMemoryClient,
    expectedUrl?: string
  ): Promise<MemoryTargetRecord | undefined>;
  resolve(context: StandardResourceContext):
    | {
        url: string;
        serverName: string;
      }
    | null
    | undefined;
  clientStatus(
    target: MemoryTargetRecord,
    connected: boolean,
    issue?: 'connection' | 'authorization'
  ): MemoryServerStatus;
};
type Owner = {
  ownerId: string;
  tenantId: string;
  userId: string;
};
export interface MemoryServerHost {
  target: MemoryTarget;
  listener: {
    status(): {
      listening: boolean;
      failed: boolean;
      origin?: string;
    };
    start(): Promise<unknown>;
    releaseMemoryListener(): Promise<unknown>;
    restoreMemoryGrants(): Promise<unknown>;
  };
  currentOwner(): Promise<Owner | null>;
  coordinate: SqliteDatabase['coordinate'];
  scan(force?: boolean): Promise<{
    listeners: (DiscoveredMcpService & {
      protocolVersion?: string;
    })[];
    scanFailed: boolean;
  }>;
  existingClient(actor: StandardActor, id: string, url: string): Promise<string>;
  availableComponents(actor: StandardActor): Promise<
    | readonly {
        installationId: string;
        componentId: string;
      }[]
    | undefined
  >;
  connectionIssue?(
    actor: StandardActor,
    id: string,
    url: string
  ): Promise<'connection' | 'authorization' | undefined>;
  connect(
    actor: StandardActor,
    id: string,
    url: string,
    consent: boolean,
    protocolVersion?: string
  ): Promise<unknown>;
  hosted: {
    start(
      actor: StandardActor,
      ownerId: string,
      onStage: (stage: MemoryStartStage) => void
    ): Promise<void>;
    origin(): string | undefined;
    status(actor: StandardActor): Promise<
      | {
          libraryId: string;
          engineOrigin: string;
        }
      | undefined
    >;
    stop(actor: StandardActor): Promise<void>;
  };
  available(): boolean;
  legacyCoreActive(): Promise<boolean>;
  /** A rollback after a failed start, or the restore at boot, did not converge. */
  restoreFailed(error: unknown, step: 'resume' | 'restore' | 'rollback'): void;
}
export interface MemoryLibraryBinding {
  packageDigest: string;
  controlVersion: number;
  toolCount: number;
  access: LibraryAccess;
}

export interface MemoryHost {
  mountOrganization(ctx: Context): Promise<void>;
  memoryRoutes: readonly HostRoute<MemoryRouteContext>[];
  saveMemoryDocumentRoute: HostRoute<MemoryRouteContext>;
  memoryUnavailable(): RouteError;
  memoryManagement: { key: string; version: string };
  memoryMcpServerName: string;
  hostedMemoryDeclaration: string;
  managedMemory: {
    directory: string;
    componentId: string;
    serverName: string;
    registration: {
      mcpServers: Record<string, { type: 'streamable-http'; url: string }>;
      integration: string;
      idempotencyKey: string;
    };
  };
  openLocalLinkeeMem(db: SqliteDatabase): Promise<MemoryTarget>;
  createMemoryServerHost(options: MemoryServerHost): {
    resumeHosted(): Promise<void>;
    restore(service: StandardPluginService): Promise<void>;
    detect: () => Promise<DiscoveredMcpService | undefined>;
    peers(): Promise<
      {
        endpoint: string;
      }[]
    >;
    stop(actor: StandardActor): Promise<void>;
    status(actor: StandardActor): Promise<MemoryServerStatus>;
    start(
      actor: StandardActor,
      installationId: string,
      endpoint?: string,
      mode?: 'server'
    ): Promise<void>;
  };
  createManagedMemoryEngine(
    root: string,
    operatorHome: string
  ): {
    current: () =>
      | {
          url: string;
          token: string;
          owner: string;
        }
      | undefined;
    start(
      owner: string,
      onStage?: (stage: MemoryStartStage) => void
    ): Promise<{
      url: string;
      token: string;
      owner: string;
    }>;
    stop: () => Promise<void>;
    close(): Promise<void>;
  };
  ownedMemoryLibraryComponent(
    actor: StandardActor,
    {
      installation,
      revision
    }: Pick<Awaited<ReturnType<StandardPluginService['inspect']>>, 'installation' | 'revision'>
  ): import('@keeco/plugin-platform').StandardComponent | undefined;
  browsableMemoryLibraries(
    session: SkillCatalogSession | null | undefined,
    actor: StandardActor,
    source: 'http-session' | 'trusted-local'
  ): Promise<Map<string, MemoryLibraryBinding>>;
  readyMemoryLibraries(
    session: SkillCatalogSession,
    actor: StandardActor,
    source: 'http-session' | 'trusted-local'
  ): Promise<(readonly [string, MemoryLibraryBinding])[]>;

  libraryAccess(tools: ReadonlySet<string>): LibraryAccess;
  commands: Record<
    | 'graph'
    | 'entities'
    | 'neighbors'
    | 'memories'
    | 'documents'
    | 'documentIndex'
    | 'evolutionStatus'
    | 'document'
    | 'passages',
    string
  >;
  experienceOperations: Record<ExperienceAction['action'], readonly string[]>;
  executeExperienceAction(
    call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
    input:
      | Exclude<ExperienceAction, { action: 'create' }>
      | { action: 'create'; id: string; experience: Experience }
  ): Promise<unknown>;
}
