import { expect, it, vi } from 'vitest';
import type { McpRegistryEntry } from '@keeco/contracts';
import type { McpRegistryProjection } from '@keeco/plugins/composition/mcp-registry';
import { memoryRegistryContribution } from '@keeco/plugins/memory/host/registry';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';

type Input = Parameters<McpRegistryProjection>[0];
const actor = { tenantId: 'tenant', subjectId: 'owner', subjectKind: 'user' as const };
const endpoint = 'http://127.0.0.1:8765/mcp';
const embedded: McpRegistryEntry = {
  kind: 'embedded',
  role: 'server-and-client',
  serviceKey: 'keeco.memory',
  name: 'Memory',
  tools: [],
  managementPath: '/memory/personal'
};
const connection: Extract<McpRegistryEntry, { kind: 'connection' }> = {
  kind: 'connection',
  role: 'client',
  installationId: 'installation',
  packageKey: 'linkeemem',
  componentId: 'mcp:linkeemem',
  name: 'Memory',
  connected: false,
  serverOrigin: 'http://127.0.0.1:8765'
};
const input = (entries: McpRegistryEntry[], installed = false): Input => ({
  actor,
  entries,
  listeners: [{ name: 'LinkeeMem', url: endpoint }],
  installedUrls: new Set(installed ? [endpoint] : []),
  installations: installed
    ? [
        {
          installation: {
            id: 'installation',
            scopeKind: 'user',
            scopeId: actor.subjectId,
            observedState: 'active'
          },
          revision: {
            packageKey: 'linkeemem',
            digest: linkeeMemOffer.agentPlugin.digest,
            components: linkeeMemOffer.agentPlugin.components
          }
        } as Input['installations'][number]
      ]
    : []
});

it('shows one detected local service and suppresses its generic discovery and embedded aliases', async () => {
  const status = vi.fn();
  const rows = await memoryRegistryContribution({ status }).project(
    input([{ kind: 'discovered', role: 'client', name: 'LinkeeMem', url: endpoint }, embedded])
  );
  expect(rows).toEqual([
    {
      kind: 'discovered',
      role: 'client',
      name: 'LinkeeMem',
      url: endpoint,
      managedBy: 'keeco.memory'
    }
  ]);
  expect(status).not.toHaveBeenCalled();
});

it('keeps an installed embedded server distinct from a client connection', async () => {
  const rows = await memoryRegistryContribution({
    status: async () => ({ state: 'running' })
  }).project(input([connection, embedded], true));
  expect(rows).toEqual([embedded]);
});

it('projects the pinned external endpoint without turning an unconnected client into a connected one', async () => {
  const selected = 'http://127.0.0.1:9876/mcp';
  const context = input(
    [{ ...connection, standaloneMcp: true, detectedUrl: endpoint }, embedded],
    true
  );
  context.listeners = [...context.listeners, { name: 'LinkeeMem', url: selected }];
  const contribution = memoryRegistryContribution({
    status: async () => ({ state: 'client', endpoint: selected, installationId: 'installation' })
  });
  const rows = await contribution.project(context);
  expect(await contribution.managedConnection!(actor, context.installations)).toEqual({
    serviceKey: 'keeco.memory',
    installationId: 'installation',
    endpoint: selected
  });
  expect(rows).toEqual([
    {
      ...connection,
      name: 'LinkeeMem',
      serverOrigin: 'http://127.0.0.1:9876',
      detectedUrl: selected,
      management: { serviceKey: 'keeco.memory', primary: true }
    }
  ]);
});

it('does not label another owner’s installation as the personal library', async () => {
  const context = input([connection], true);
  context.actor = { ...actor, subjectId: 'different-owner' };
  const contribution = memoryRegistryContribution({
    status: async () => ({ state: 'client', endpoint, installationId: 'installation' })
  });
  expect(await contribution.project(context)).toEqual([]);
  expect(
    await contribution.managedConnection!(context.actor, context.installations)
  ).toBeUndefined();
});
