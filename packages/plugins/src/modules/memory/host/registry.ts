import type { McpRegistryEntry } from '@keeco/contracts';
import type { StandardActor } from '@keeco/plugin-platform';
import type { McpRegistryProjection } from '../../../composition/mcp-registry.js';
import {
  hostedMemoryDeclaration,
  memoryManagement,
  linkeeMemConnection,
  type MemoryServerStatus
} from '../public.js';
import { isShippedLinkeeMemDigest } from './offer.js';
import { ownedMemoryLibraryComponent } from './library-registration.js';
import { isLocalLinkeeMem, preferredLocalLinkeeMem } from './local-client.js';

export function memoryRegistryProjection(server?: {
  status(actor: StandardActor): Promise<MemoryServerStatus>;
}): McpRegistryProjection {
  return async ({ actor, installations, listeners, installedUrls, entries }) => {
    const coreInstalled = installations.some(({ revision }) =>
      isShippedLinkeeMemDigest(revision.digest)
    );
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
          coreMemoryClient: true,
          memoryLibrary: true,
          name: 'LinkeeMem',
          serverOrigin: new URL(state.endpoint).origin,
          ...(detectedUrl ? { detectedUrl } : {})
        });
      } else
        result.push({
          ...entry,
          ...(entry.componentId === library?.id ? { memoryLibrary: true as const } : {})
        });
    }
    if (detected && !installedUrls.has(detected.url) && detected.url !== state?.endpoint)
      result.push({
        ...detected,
        name: 'LinkeeMem',
        kind: 'discovered',
        role: 'client',
        managedByMemory: true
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
}
