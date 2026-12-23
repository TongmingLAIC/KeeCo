import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { isolatedHostKey } from '../helpers/isolated-host-key.js';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock('@keeco/plugins/composition/bindings/browser.integration');
  vi.doUnmock('@keeco/plugins/composition/bindings/computer.integration');
  vi.doUnmock('@keeco/plugins/composition/bindings/memory.host');
  vi.doUnmock('@keeco/plugins/composition/bindings/memory.context');
  vi.doUnmock('@keeco/plugins/composition/bindings/external.integration');
});

it.each(['browser', 'computer'] as const)(
  'removes only the %s tool family when its provider is absent',
  async (family) => {
    vi.doMock('@keeco/plugins/composition/bindings/' + family + '.integration', () => ({
      default: []
    }));
    const api = await import('../../apps/api/src/interaction-compose.js');
    const deps = { store: new InMemoryRunStore(), invoke: () => null };
    const entries = [
      [
        'browser',
        api.browserNativeToolSpecs(),
        api.browserCapabilityIds,
        new api.BrowserToolTarget(deps)
      ],
      [
        'computer',
        api.computerNativeToolSpecs(),
        api.computerCapabilityIds,
        new api.ComputerToolTarget(deps)
      ]
    ] as const;
    for (const [name, tools, ids, target] of entries) {
      expect(tools.map((t) => t.id)).toEqual(ids);
      expect(ids.includes(name + '.open')).toBe(name !== family);
      expect(target.canExecute(name + '.open')).toBe(name !== family);
      if (name === family) {
        expect(tools).toEqual([]);
        expect(target.describeCapability(name + '.open')).toBeNull();
      }
    }
  }
);

it('does not open or advertise a memory library without its owner', async () => {
  vi.doMock('@keeco/plugins/composition/bindings/memory.host', () => ({ default: [] }));
  const api = await import('../../apps/api/src/memory-library-content.js');
  const session = {} as import('../../apps/api/src/standard-mcp-session.js').StandardMcpSession;
  const actor = { tenantId: 't', subjectId: 'u', subjectKind: 'user' as const };
  const resolveActor = vi.fn(() => actor);
  expect(await api.memoryLibraryUIBindings([], session, resolveActor, 'trusted-local')).toEqual([]);
  expect(resolveActor).not.toHaveBeenCalled();
  await expect(
    api.readMemoryLibrary(session, actor, 'id', { view: 'graph' }, 'trusted-local')
  ).rejects.toThrow('Library not found');
});

it('boots local MCP sharing without memory, external agents or interaction drivers', async () => {
  for (const slot of [
    'browser.integration',
    'computer.integration',
    'external.integration',
    'memory.context',
    'memory.host'
  ])
    vi.doMock('@keeco/plugins/composition/bindings/' + slot, () => ({ default: [] }));
  const { startPersonalLocal } = await import('../../apps/api/src/local-entry.js');
  const root = await mkdtemp(join(tmpdir(), 'keeco-optional-integrations-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'artifacts') },
        logging: { level: 'silent' },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_integrations'
        }
      }),
      {
        admissionRuns: true,
        hostKey: isolatedHostKey(),
        userTerminalHome: root,
        localMcpListeners: async () => []
      }
    );
    for (const name of [
      'memory',
      'memoryCalls',
      'nativeAgentCatalog',
      'browserUse',
      'computerUse'
    ] as const)
      expect(host.runtime.context.get(name)).toBeFalsy();
    expect(host.app.hasRoute({ method: 'GET', url: '/api/v1/external-agents' })).toBe(false);
    expect(host.app.hasRoute({ method: 'GET', url: '/api/v1/memory/document' })).toBe(false);
    expect(host.app.hasRoute({ method: 'GET', url: '/api/v1/plugin-mcp/installations/:id' })).toBe(
      true
    );
  } finally {
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 60000);
