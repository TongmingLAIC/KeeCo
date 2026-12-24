import { join } from 'node:path';
import type { AppConfig } from '@keeco/config';
import type { HostNetworkResolver } from '@keeco/contracts';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { Inject } from '@keeco/cordis';
import type { ProjectDependencyRuntimePort } from '@keeco/plugins/composition/libraries/workspace/sandbox';
import {
  createLocalCodeSandboxPlugin,
  createNpmDependencyRuntime,
  usesNativeWorkspaceSandbox
} from '@keeco/execution-plane';
import workspaces, {
  type PersonalWorkspace
} from '@keeco/plugins/composition/bindings/personal.workspace';
import { DNSAddressResolver, SafeWebTransport } from '@keeco/websearch';

export function resolveWorkspaceProfile(providers: readonly PersonalWorkspace[]) {
  const folders = optionalProvider(
    providers.flatMap((entry) => entry.folders ?? []),
    'workspace folders'
  );
  const repositories =
    folders &&
    optionalProvider(
      providers.flatMap((entry) => entry.repositories ?? []),
      'workspace repositories'
    );
  const peers = providers.flatMap((entry) => entry.peers ?? []);
  return { providers, folders, repositories, peers };
}
export const workspaceProfile = resolveWorkspaceProfile(workspaces);

export function personalWorkspaceRegistrations(
  config: AppConfig,
  root: string,
  resolveSystemProxy?: HostNetworkResolver,
  dependencies?: () => ProjectDependencyRuntimePort,
  profile = workspaceProfile
) {
  if (!profile.folders) return [];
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
  const entries = profile.providers.flatMap(
    (entry) =>
      entry.registrations?.({
        snapshots,
        dependencies: openDependencies,
        sandbox: () => createLocalCodeSandboxPlugin(image, mode)
      }) ?? []
  );
  const provided = new Set(['localProjectFolders', 'sqliteDatabase']);
  const pending = new Set(entries);
  for (let count = -1; pending.size !== count;) {
    count = pending.size;
    for (const entry of pending) {
      const { inject, provide } = entry.plugin;
      if (!Object.keys(Inject.resolve(inject)).every((key) => provided.has(key))) continue;
      for (const service of typeof provide === 'string' ? [provide] : (provide ?? []))
        provided.add(service);
      pending.delete(entry);
    }
  }
  return entries.filter((entry) => !pending.has(entry));
}
