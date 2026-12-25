import type { McpRegistryEntry } from '@keeco/contracts';
import type { StandardActor } from '@keeco/plugin-platform';
import type {
  McpRegistryContribution,
  McpRegistryProjection
} from '../../../composition/mcp-registry.js';
import {
  hostedMemoryDeclaration,
  memoryManagement,
  linkeeMemConnection,
  type MemoryServerStatus
} from '../public.js';
import { isShippedLinkeeMemDigest } from './offer.js';
import {
  memoryLibraryRegistrations,
  ownedMemoryLibraryComponent,
  type BrowsableMemoryLibraries
} from './library-registration.js';
import { isLocalLinkeeMem, preferredLocalLinkeeMem } from './local-client.js';

export function memoryRegistryContribution(
  server?: {
    status(actor: StandardActor): Promise<MemoryServerStatus>;
  },
  browsable?: BrowsableMemoryLibraries
): McpRegistryContribution {
  const installed = (installations: Parameters<McpRegistryProjection>[0]['installations']) =>
    installations.some(({ revision }) => isShippedLinkeeMemDigest(revision.digest));
  const project: McpRegistryProjection = async ({
    actor,
    installations,
    listeners,
    installedUrls,
    entries
  }) => {
    const coreInstalled = installed(installations);
    const state = coreInstalled ? await server?.status(actor) : undefined;
    const clientOnly = !!state?.endpoint && !!state.installationId;
    const local = listeners.filter(isLocalLinkeeMem);
    const detected = !coreInstalled ? preferredLocalLinkeeMem(local) : undefined;
    const connectedUrls = new Set(installedUrls);
    let memory: Extract<McpRegistryEntry, { kind: 'embedded' }> | undefined;
    const result: McpRegistryEntry[] = [];
    for (const entry of entries) {
      if (entry.kind === 'embedded') continue;
      if (entry.kind === 'discovered') {
        if (
          local.some((item) => item.url === entry.url) ||
          connectedUrls.has(new URL(entry.url).href)
        )
          continue;
        result.push(entry);
        continue;
      }
      if (entry.kind !== 'connection') {
        result.push(entry);
        continue;
      }
      const row = installations.find(
        ({ installation }) => installation.id === entry.installationId
      );
      if (!row) {
        result.push(entry);
        continue;
      }
      const library = ownedMemoryLibraryComponent(actor, row);
      const config = library?.descriptor.config;
      if (
        config &&
        typeof config === 'object' &&
        'url' in config &&
        config.url === hostedMemoryDeclaration
      )
        continue;
      const shipped =
        isShippedLinkeeMemDigest(row.revision.digest) &&
        entry.componentId === 'mcp:' + linkeeMemConnection.serverName;
      const core =
        clientOnly &&
        row.installation.id === state.installationId &&
        entry.componentId === library?.id;
      if (shipped) {
        if (!library) continue;
        if (!clientOnly || state?.localServer?.state === 'running')
          memory = {
            ...(entries.find(
              (item): item is Extract<McpRegistryEntry, { kind: 'embedded' }> =>
                item.kind === 'embedded' && item.serviceKey === memoryManagement.key
            ) ?? {
              kind: 'embedded',
              role: 'server-and-client',
              serviceKey: memoryManagement.key,
              name: 'LinkeeMem',
              tools: [],
              managementPath: '/market/plugins?plugin=linkeemem'
            }),
            ...(entry.icon ? { icon: entry.icon } : {})
          };
        if (!core) continue;
      }
      if (core && state.endpoint) {
        connectedUrls.add(state.endpoint);
        const { standaloneMcp: _standalone, detectedUrl: _detected, ...connection } = entry;
        const detectedUrl = listeners.find((item) => item.url === state.endpoint)?.url;
        result.push({
          ...connection,
          management: { serviceKey: memoryManagement.key, primary: true },
          name: 'LinkeeMem',
          serverOrigin: new URL(state.endpoint).origin,
          ...(detectedUrl ? { detectedUrl } : {})
        });
      } else
        result.push({
          ...entry,
          ...(entry.componentId === library?.id
            ? { management: { serviceKey: memoryManagement.key } }
            : {})
        });
    }
    if (detected && !installedUrls.has(detected.url) && detected.url !== state?.endpoint)
      result.push({
        ...detected,
        name: 'LinkeeMem',
        kind: 'discovered',
        role: 'client',
        managedBy: memoryManagement.key
      });
    result.push(
      ...entries.filter(
        (entry) =>
          entry.kind === 'embedded' &&
          (entry.serviceKey !== memoryManagement.key || (!memory && !clientOnly && !detected))
      )
    );
    if (memory) result.push(memory);
    return result;
  };
  return {
    project,
    registrations: {
      integration: linkeeMemConnection.serverName,
      async list(actor, rows) {
        const state = installed(rows) ? await server?.status(actor) : undefined;
        return memoryLibraryRegistrations(actor, rows, state, browsable);
      }
    },
    async managedConnection(actor, installations) {
      if (!installed(installations)) return;
      const state = await server?.status(actor);
      if (!state?.installationId) return;
      const row = installations.find(
        ({ installation }) => installation.id === state.installationId
      );
      if (!row || !ownedMemoryLibraryComponent(actor, row)) return;
      return {
        installationId: row.installation.id,
        serviceKey: memoryManagement.key,
        ...(state.endpoint ? { endpoint: state.endpoint } : {})
      };
    }
  };
}
