import { InMemoryRunStore } from '@keeco/agent-runtime';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('@keeco/plugins/composition/bindings/browser.integration');
  vi.doUnmock('@keeco/plugins/composition/bindings/computer.integration');
  vi.doUnmock('@keeco/plugins/composition/bindings/memory.host');
  vi.resetModules();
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
