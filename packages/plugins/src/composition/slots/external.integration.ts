import type {
  DesktopExternalAgentSetup,
  DesktopExternalAgentDiscovery,
  DesktopExternalAgentLibrary,
  ExternalAgentStore,
  ExternalAgentAuthority,
  ExternalProjectGrants,
  NativeRunningAgents,
  NativeAgentCatalogLinks,
  StoredExternalActivity,
  SkillFramework
} from '../../libraries/external-protocol.js';
import type { Context, Plugin } from '@keeco/cordis';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { SecretsAccess } from '@keeco/secrets';
import type {
  ExternalAgentLibrary,
  ExternalAgentAvailability,
  ExternalAgentProvider,
  NativeAgentHistory
} from '@keeco/contracts';
import type {
  ProjectActor,
  ProjectRepository,
  SessionStore,
  SessionSqliteDatabase
} from '@keeco/session';
import type { BuiltinToolContribution } from '../../modules/types.js';
type Configured = NonNullable<
  NonNullable<import('@keeco/config').AppConfig['personal']>['externalAgents']
>;
type DirectoryEntry = Pick<
  ExternalAgentAvailability,
  | 'provider'
  | 'namespace'
  | 'name'
  | 'description'
  | 'i18n'
  | 'icon'
  | 'connectionProtocol'
  | 'supportedProtocols'
  | 'aliases'
  | 'installationUrl'
  | 'references'
>;
/** Read the reviewed releases shipped with this host. The native provider key is a protocol alias. */
export interface ExternalAgentRelease {
  definition: DirectoryEntry;
  entry: import('@keeco/cordis-plugin-loader').EntryOptions;
  executable: boolean;
  nativeProtocol: string | undefined;
  configuredProtocol: string | undefined;
  platforms: ('linux' | 'windows' | 'macos' | 'android' | 'ios' | 'web')[];
  order: number;
}

export interface ExternalIntegration {
  releases: readonly ExternalAgentRelease[];
  supportsNativeSessionResume(provider: string): boolean;
  externalAgentConnectionAvailability(
    agent: ExternalAgentAvailability,
    accountId: string,
    setup?: Pick<DesktopExternalAgentSetup, 'view'>
  ): Promise<ExternalAgentAvailability>;
  projectExternalActivity(
    store: Pick<SessionStore, 'appendEvents'>,
    scope: { tenantId: string },
    activity: StoredExternalActivity,
    run?: RunRecord
  ): Promise<void>;
  skillFrameworks(home: string, profile: string, searchPath: string): SkillFramework[];
  runningAgents(options: {
    claudeExecutable: () => Promise<string | undefined>;
    library?: (provider: ExternalAgentProvider) => Promise<ExternalAgentLibrary>;
  }): NativeRunningAgents;
  catalog(ctx: Context):
    | {
        library: Pick<DesktopExternalAgentLibrary, 'read' | 'history'>;
        links: Pick<
          NativeAgentCatalogLinks,
          'sources' | 'history' | 'freezeHistory' | 'linkObservedSession'
        >;
      }
    | undefined;
  createCatalog(input: {
    db: SessionSqliteDatabase;
    projects: ProjectRepository;
    sessions: SessionStore;
    workspaceId: string;
    nativeAcp?: Configured;
    library?: DesktopExternalAgentLibrary;
    enabled(provider: ExternalAgentProvider): boolean;
    ownedTurns(provider: ExternalAgentProvider, sessionId: string, ref: string): Promise<string[]>;
    projectHistory(
      actor: ProjectActor,
      sessionId: string,
      history: NativeAgentHistory
    ): Promise<boolean>;
  }): Plugin.Object;
  open(input: {
    configured: Configured;
    db: SqliteDatabase;
    root: string;
    active(provider: ExternalAgentProvider): boolean;
    secrets: Pick<SecretsAccess, 'seal' | 'unseal'>;
  }): Promise<{
    discovery: DesktopExternalAgentDiscovery;
    setup: DesktopExternalAgentSetup;
    path: string;
    projectGrants: ExternalProjectGrants;
    store: ExternalAgentStore;
    connect(
      release: ExternalAgentRelease,
      runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
      authority: ExternalAgentAuthority
    ): Promise<Plugin.Object & { sessionTools(ctx: Context): BuiltinToolContribution[] }>;
  }>;
}
