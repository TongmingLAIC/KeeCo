import type { McpRegistryContribution } from '../mcp-registry.js';
import type {
  StandardActor,
  StandardPackageSupply,
  StandardPluginService,
  StandardRevision
} from '@keeco/plugin-platform';

type Installation = Awaited<ReturnType<StandardPluginService['install']>>;
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Lifecycle providers add their own host services by declaration merging.
export interface StandardPluginHosts {}
export type LifecycleFailure = { error: string; status: number };
export interface StandardLifecycle {
  key: string;
  packageKey: string;
  runtimeKey: string;
  privateDirectories?: readonly string[];
  webHosts?(
    view: () => Promise<{ active: boolean; status: string } | null | undefined>
  ): StandardPluginHosts;
  catalog?(hosts: StandardPluginHosts): {
    offer: {
      key: string;
      agentPlugin: StandardPackageSupply;
      scope(actor: StandardActor): Promise<'tenant' | 'user'>;
    };
    registry?: McpRegistryContribution;
  };
  matches(digest: string): boolean;
  previous(
    service: StandardPluginService,
    actor: StandardActor,
    revisions: readonly StandardRevision[],
    installations: Awaited<ReturnType<StandardPluginService['listInstallations']>>
  ): Promise<StandardRevision | undefined>;
  revision(service: StandardPluginService, actor: StandardActor): Promise<StandardRevision>;
  installFailure: LifecycleFailure;
  create(
    hosts: StandardPluginHosts,
    service: StandardPluginService
  ): {
    routes: readonly {
      method: 'get' | 'post';
      path: `/api/v1/standard-plugins/builtins/${string}/${string}`;
      run(actor: StandardActor, query: unknown): Promise<{ value: unknown } | LifecycleFailure>;
    }[];
    prepare(input: unknown):
      | LifecycleFailure
      | {
          idempotencyKey?: string | undefined;
          start(
            actor: StandardActor,
            installation: Installation,
            warn: (code: unknown, message: string) => void
          ): Promise<{ server: object } | LifecycleFailure>;
        };
    managedMcp?: {
      integration: string;
      conflict: string;
      resolve(
        actor: StandardActor,
        target: URL,
        library: boolean
      ): Promise<string | null | undefined>;
    };
  };
}
