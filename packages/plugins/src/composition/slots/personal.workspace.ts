import type { Context, Plugin } from '@keeco/cordis';
import type { ProjectWorkspaceResolution } from '@keeco/contracts';
import type { SqlProjects } from '@keeco/session';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { RepositoryHostingOptions } from '@keeco/repository-hosting';
import type {
  RepositoryCloneRunner,
  RepositoryPushTransportFactory
} from '../../libraries/repository/index.js';
import type { LocalProjectFolders } from '../../libraries/workspace/folders.js';
import type { ProjectFileToolHost } from '../../libraries/workspace/files.js';
import type { ProjectToolHost } from '../../libraries/workspace/projects.js';
import type { ProjectDependencyRuntimePort } from '../../libraries/workspace/sandbox.js';
import type {
  PeerFileAuthority,
  PeerFilesOptions,
  PeerHandoffCommands,
  PeerSyncCommands
} from '../../libraries/workspace/peers.js';
import type { PluginRegistration } from '../mount.js';
import type { BuiltinToolContribution } from '../../modules/types.js';

type Actor = { tenantId: string; userId: string };
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Workspace providers declare the live Cordis services they consume.
export interface PersonalWorkspaceServices {}
type Registration = PluginRegistration & { id: string };
type ProjectStorage = { db: SqliteDatabase; projects: SqlProjects };
export interface PersonalWorkspace {
  module: string;
  folders?(
    host: ProjectStorage & {
      dataRoot: string;
      searchHome?: string;
      pick(): Promise<string | null>;
      resolveWorkspaceRoot(): Promise<ProjectWorkspaceResolution>;
    }
  ): Plugin.Object;
  registrations?(host: {
    snapshots: string;
    dependencies(): ProjectDependencyRuntimePort;
    sandbox(): Plugin.Object;
  }): readonly Registration[];
  repositories?: {
    hosting(context: Context): Pick<RepositoryHostingOptions, 'clone' | 'cloneJobs' | 'push'>;
    plugins(
      host: ProjectStorage & {
        folders: LocalProjectFolders;
        transport?: RepositoryPushTransportFactory;
        runner?: RepositoryCloneRunner;
      }
    ): readonly Plugin.Object[];
  };
  peers?(
    host: Omit<PeerFilesOptions, 'peer'> & {
      authority: PeerFileAuthority;
      sync: PeerSyncCommands;
      handoff: PeerHandoffCommands;
    }
  ): readonly { plugin: Plugin.Object; service: string }[];
  commandSandbox?: boolean;
  create(
    host: ProjectFileToolHost &
      ProjectToolHost & {
        service<K extends keyof PersonalWorkspaceServices>(
          name: K
        ): PersonalWorkspaceServices[K] | undefined;
        codingRoot(actor: Actor, sessionId: string): Promise<string | null>;
        workspaceTarget(
          actor: Actor,
          sessionId: string
        ): Promise<{ projectId: string; lifecycle: string }>;
        access(actor: Actor, id: string): Promise<{ validate(): Promise<void> }>;
        authorize(
          runId: string,
          capability: string,
          args: Record<string, unknown>,
          call?: { sessionId: string; callId: string }
        ): Promise<boolean>;
      }
  ): {
    workspace?: readonly BuiltinToolContribution[];
    commands?: readonly BuiltinToolContribution[];
    preparation?: readonly BuiltinToolContribution[];
  };
}
