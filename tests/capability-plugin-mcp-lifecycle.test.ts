import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstalledMcpReadyComponent } from '@keeco/protocol-mcp';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { startMcpDshToolSync } from '@keeco/execution-plane';
import { mcpToolPrefixes } from '@keeco/plugins/composition/mcp-registry';

const component = (): InstalledMcpReadyComponent => ({
  tenantId: 'tenant-a',
  installationId: 'installation-a',
  controlVersion: 1,
  packageKey: 'example',
  packageDigest: 'revision-a',
  componentId: 'mcp:remote',
  componentName: 'Remote',
  tools: [
    {
      capabilityId: 'fixture:search',
      name: 'search',
      description: 'Search',
      inputSchema: { type: 'object' }
    }
  ]
});
const recorder = () => {
  const live = new Map<string, ToolDefinition>();
  const register = vi.fn((tools: readonly ToolDefinition[]) => {
    for (const tool of tools) {
      if (live.has(tool.name)) throw new Error('duplicate');
      live.set(tool.name, tool);
    }
    return () => {
      for (const tool of tools) live.delete(tool.name);
    };
  });
  return { live, register };
};
afterEach(() => vi.useRealTimers());

describe('installed plugin lifecycle through the unified capability registration', () => {
  it('keeps recorded MCP aliases stable without changing the operation or unrelated tools', () => {
    const library = { ...component(), packageKey: 'linkeemem', componentId: 'mcp:linkeemem' };
    library.tools[0] = { ...library.tools[0]!, name: 'memory_recall' };
    const r = recorder();
    const sync = startMcpDshToolSync({
      owner: { readyComponents: () => [library, component()] },
      toolPrefixes: mcpToolPrefixes,
      register: r.register,
      pollMs: 0
    });
    try {
      expect(
        r.live.get('linkeemem_memory_recall_7cd7335e74e3189f986c')?.executionPin?.operation
      ).toBe('memory_recall');
      expect(r.live.has('mcp.example.mcp:remote.search')).toBe(true);
    } finally {
      sync.stop();
    }
  });

  it('refreshes closures on configuration/version changes without renaming the authorized operation', () => {
    let current = component();
    const r = recorder();
    const sync = startMcpDshToolSync({
      owner: { readyComponents: () => [current] },
      register: r.register,
      pollMs: 0
    });
    try {
      const name = [...r.live.keys()][0]!;
      const before = r.live.get(name)!;
      current = { ...current, controlVersion: 2 };
      sync.resync();
      const configured = r.live.get(name)!;
      expect(configured).not.toBe(before);
      expect(configured.executionPin).toEqual(before.executionPin);
      expect(configured.parameters).toEqual(before.parameters);
      current = { ...current, packageDigest: 'revision-b' };
      sync.resync();
      expect(r.live.get(name)).not.toBe(configured);
      sync.resync();
      expect(r.register).toHaveBeenCalledTimes(3);
    } finally {
      sync.stop();
    }
    expect(r.live.size).toBe(0);
  });

  it('keeps one logical operation across cross-tenant installations and removes only withdrawn instances', () => {
    const first = component();
    let current = [first];
    const r = recorder();
    const sync = startMcpDshToolSync({
      owner: { readyComponents: () => current },
      register: r.register,
      pollMs: 0
    });
    try {
      expect(r.live.size).toBe(1);
      current = [first, { ...first, installationId: 'installation-b', tenantId: 'tenant-b' }];
      sync.resync();
      expect(r.live.size).toBe(1);
      current = [current[1]!];
      sync.resync();
      expect([...r.live.values()][0]?.catalogScope).toEqual({ tenantId: 'tenant-b' });
    } finally {
      sync.stop();
    }
  });

  it('retracts partial registrations when starting the sync fails', () => {
    const current = component();
    current.tools.push({ ...current.tools[0]!, name: 'read' });
    const r = recorder();
    expect(() =>
      startMcpDshToolSync({
        owner: { readyComponents: () => [current] },
        pollMs: 0,
        register: (tools) => {
          if (tools[0]?.name.endsWith('.read')) throw new Error('registration failed');
          return r.register(tools);
        }
      })
    ).toThrow('registration failed');
    expect(r.live.size).toBe(0);
  });

  it('reports background registration failure and recovers on the next refresh', async () => {
    vi.useFakeTimers();
    let current: InstalledMcpReadyComponent[] = [],
      fail = true;
    const r = recorder(),
      onError = vi.fn();
    const sync = startMcpDshToolSync({
      owner: { readyComponents: () => current },
      pollMs: 100,
      onError,
      register: (tools) => {
        if (fail) throw new Error('registration failed');
        return r.register(tools);
      }
    });
    try {
      current = [component()];
      await vi.advanceTimersByTimeAsync(100);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(r.live.size).toBe(0);
      fail = false;
      await vi.advanceTimersByTimeAsync(100);
      expect(r.live.size).toBe(1);
      sync.stop();
      await vi.advanceTimersByTimeAsync(100);
      expect(r.live.size).toBe(0);
    } finally {
      sync.stop();
    }
  });
});
