import { join } from 'node:path';
import type { AppConfig } from '@keeco/config';
import type { HostNetworkResolver } from '@keeco/contracts';
import type { PluginRegistration } from '@keeco/plugins/composition';
import {
  createWorkspaceEnvironmentsPlugin,
  localWorkspaceChangesPlugin,
  localWorkspaceFilesPlugin,
  type ProjectDependencyRuntimePort
} from '@keeco/plugins/project-files';
import {
  createLocalCodeSandboxPlugin,
  createNpmDependencyRuntime,
  createWorkspaceExecutionPlugin,
  usesNativeWorkspaceSandbox
} from '@keeco/execution-plane';
import { localWorkspaceGitPlugin } from '@keeco/plugins/git/local';
import { DNSAddressResolver, SafeWebTransport } from '@keeco/websearch';

export function personalWorkspaceRegistrations(
  config: AppConfig,
  root: string,
  resolveSystemProxy?: HostNetworkResolver,
  dependencies?: () => ProjectDependencyRuntimePort
) {
  const snapshots = join(root, 'coding-snapshots');
  const image = config.projects?.sandboxImage;
  const mode = config.personal?.codingSandbox;
  const openDependencies =
    dependencies ??
    (() =>
      createNpmDependencyRuntime(
        new SafeWebTransport({
          proxyMode: config.websearch.proxyMode,
          proxyUrl: config.websearch.proxyUrl,
          noProxy: config.websearch.noProxy,
          ...(resolveSystemProxy
            ? { systemProxy: async (url: string) => (await resolveSystemProxy(url)).proxyUrl }
            : {}),
          resolver: new DNSAddressResolver(config.websearch.dnsServers)
        }),
        usesNativeWorkspaceSandbox(image, mode)
      ));
  return [
    {
      id: 'local-workspace-files',
      name: '@keeco/workspace/files',
      plugin: localWorkspaceFilesPlugin
    },
    {
      id: 'local-workspace-changes',
      name: '@keeco/workspace/changes',
      plugin: localWorkspaceChangesPlugin
    },
    { id: 'local-workspace-git', name: '@keeco/workspace/git', plugin: localWorkspaceGitPlugin },
    {
      id: 'local-workspace-sandbox',
      name: '@keeco/workspace/sandbox',
      plugin: createLocalCodeSandboxPlugin(image, mode)
    },
    {
      id: 'local-workspace-environments',
      name: '@keeco/workspace/environments',
      plugin: createWorkspaceEnvironmentsPlugin(join(snapshots, 'environments'), openDependencies)
    },
    {
      id: 'local-workspace-execution',
      name: '@keeco/workspace/execution',
      plugin: createWorkspaceExecutionPlugin(snapshots, true)
    }
  ] satisfies (PluginRegistration & { id: string })[];
}
