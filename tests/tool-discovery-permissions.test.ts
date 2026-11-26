import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import { localizedText } from '@keeco/contracts';
import { expect, it, vi } from 'vitest';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { NativeAgentTools, defineNativeToolDefinitions } from '@keeco/execution-plane';
import type { NativeToolInvoker } from '../packages/execution-plane/src/harness/native-tool-bridge.js';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { preparedGeneration } from './fixtures/dsh-run-path/helpers.js';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import {
  CapabilityPermissions,
  permissionDigest,
  type CapabilityPermissionStorage
} from '@keeco/execution-plane';
import type { SystemCapability } from '../packages/execution-plane/src/system-capability-catalog.js';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture(readCapability = 'project.files.read', otherReadCapability = 'files.read') {
  const { run } = await evidenceFixture();
  run.status = 'running';
  run.barrier = { active: false } as typeof run.barrier;
  const definitions: SystemCapability[] = [readCapability, otherReadCapability].map((id) => ({
    id,
    capability: id,
    title: id,
    description: 'read files',
    domain: '文件',
    registered: true,
    sideEffect: 'none',
    schema: { type: 'object' }
  }));
  run.binding = {
    ...run.binding!,
    tools: definitions.map(({ id }) => ({
      capability: id,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    }))
  };
  const enabled = new Set([readCapability]);
  let blocked = false;
  const storage: CapabilityPermissionStorage = {
    identity: vi.fn(async () => ({
      accountId: 'account',
      contexts: [
        {
          id: 'owner',
          tenantId: 'tenant',
          name: 'test',
          kind: 'organization' as const,
          state: 'active' as const,
          requiresEnterpriseAuthentication: false
        }
      ]
    })),
    settings: vi.fn(async (_account: string, ids: string[]) =>
      ids.map((id) => ({
        capability: id,
        enabled: enabled.has(id),
        revision: 1,
        authorization_scope: {
          contextIds: ['owner'],
          definitionDigest: permissionDigest({ type: 'object' })
        }
      }))
    ),
    policies: vi.fn(async (ids: string[]) =>
      ids.map((id) => ({
        capability: id,
        tenant_id: 'tenant',
        allow_use: !blocked,
        allow_delegation: true,
        allow_persistent: true
      }))
    ),
    updateSettings: vi.fn(),
    executors: vi.fn(),
    list: vi.fn(),
    getRun: vi.fn()
  };
  const permissions = new CapabilityPermissions(storage, () => definitions);
  const native = new NativeAgentTools({ store: new InMemoryRunStore(), permissions });
  const tool = agentRuntimeTools({
    store: {} as never,
    catalog: native,
    moduleForCapability: builtinCapabilityOwner
  }).find((tool) => tool.id === 'tools.load')!;
  const discover = (input: object) =>
    tool.run(tool.schema.parse(input), run, undefined, {
      callId: 'discovery',
      toolCatalog: definitions.map(({ id, description, schema }) => ({
        id,
        description: localizedText(description),
        inputSchema: schema
      }))
    });
  return {
    run,
    definitions,
    enabled,
    storage,
    permissions,
    native,
    discover,
    tool,
    block: () => {
      blocked = true;
    }
  };
}

it('authorizes only search matches and refuses disabled exact-name loads and inventory entries', async () => {
  const f = await fixture();
  try {
    expect(await f.discover({ query: 'read files', limit: 1 })).toMatchObject({
      loadedTools: ['project.files.read'],
      hasMore: true
    });
    expect(f.storage.identity).toHaveBeenCalledTimes(1);
    // Discovery reads both executor settings and the shared system policy.
    expect(f.storage.settings).toHaveBeenCalledTimes(2);
    expect(f.storage.settings).toHaveBeenCalledWith(
      'account',
      ['project.files.read'],
      'system:keeco'
    );
    await expect(f.discover({ names: ['files.read'] })).rejects.toThrow(
      'Only tools currently available'
    );
    expect(await f.discover({})).toEqual({
      tools: [{ id: 'project.files.read', version: '1.0.0' }]
    });
    f.enabled.delete('project.files.read');
    expect(await f.discover({ query: 'read files' })).toMatchObject({ loadedTools: [] });
    expect(
      await f.permissions.offer(f.run, 'project.files.read', { path: 'README.md' })
    ).toBeNull();
  } finally {
    await f.native.close();
  }
});

it('accepts purpose text with exact names without broadening authorization or discovery', async () => {
  const f = await fixture();
  try {
    expect(await f.discover({ names: ['project.files.read'], query: 'read files' })).toMatchObject({
      loadedTools: ['project.files.read'],
      hasMore: false
    });
    await expect(f.discover({ names: ['files.read'], query: 'read files' })).rejects.toThrow(
      'Only tools currently available'
    );
  } finally {
    await f.native.close();
  }
});

it('continues searching after a denied best match without authorizing unrelated operations', async () => {
  const f = await fixture();
  try {
    f.definitions.reverse();
    expect(await f.discover({ query: 'read files', limit: 1 })).toMatchObject({
      loadedTools: ['project.files.read'],
      hasMore: false
    });
    expect(f.storage.settings).toHaveBeenCalledWith('account', ['files.read'], 'system:keeco');
    expect(f.storage.settings).toHaveBeenCalledWith(
      'account',
      ['project.files.read'],
      'system:keeco'
    );
  } finally {
    await f.native.close();
  }
});

// Regression: a model asking for limit: 40 (as agent.result allows) must not be
// refused by a tighter tools.load cap; only values beyond the shared 50 cap fail.
it('accepts discovery limits up to 50 and refuses 51', async () => {
  const f = await fixture();
  try {
    await expect(f.discover({ module: 'project-files', limit: 40 })).resolves.toMatchObject({
      module: 'project-files',
      operations: ['project.files.read']
    });
    expect(f.tool.schema.safeParse({ module: 'project-files', limit: 50 }).success).toBe(true);
    expect(f.tool.schema.safeParse({ module: 'project-files', limit: 51 }).success).toBe(false);
  } finally {
    await f.native.close();
  }
});

it.each(['policy', 'contract', 'tenant'] as const)(
  'uses the execution offer rules for %s changes',
  async (change) => {
    const f = await fixture();
    try {
      expect(await f.permissions.discoverable(f.run, ['project.files.read'])).toEqual(
        new Set(['project.files.read'])
      );
      if (change === 'policy') f.block();
      if (change === 'contract')
        f.definitions[0]!.schema = { type: 'object', required: ['newContract'] };
      if (change === 'tenant') f.definitions[0]!.tenantId = 'other-tenant';
      const offer = await f.permissions.offer(f.run, 'project.files.read', { path: 'README.md' });
      if (change === 'contract') {
        expect(await f.permissions.discoverable(f.run, ['project.files.read'])).toEqual(
          new Set(['project.files.read'])
        );
        expect(offer?.accountAuthorized).toBe(false);
        expect(await f.permissions.allows('owner', offer!, f.run)).toBe(false);
      } else {
        expect(await f.permissions.discoverable(f.run, ['project.files.read'])).toEqual(new Set());
        expect(offer).toBeNull();
      }
    } finally {
      await f.native.close();
    }
  }
);

it('refuses a project file call without its application declaration even with a matching per-call receipt', async () => {
  const f = await fixture();
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.storage.approvedCall = async () => ({
      tool: 'project.files.read',
      args: { path: 'README.md' },
      decidedBy: 'owner'
    });
    await expect(
      f.permissions.assertCall(f.run, 'project.files.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('application_call_declaration_required');
  } finally {
    await f.native.close();
  }
});

it('discovers unconfigured capabilities but requires an exact single-call approval at execution', async () => {
  const f = await fixture('fixture.read', 'fixture.other.read');
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    f.run.status = 'running';
    f.run.barrier = { active: false } as typeof f.run.barrier;
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.storage.approvedCall = vi.fn(async (_run, call) =>
      call === 'approved-call'
        ? {
            tool: 'fixture.read',
            args: { path: 'README.md' },
            decidedBy: 'owner'
          }
        : null
    );
    const discovered = await f.discover({ query: 'read files' });
    expect(discovered).toMatchObject({
      loadedTools: expect.arrayContaining(['fixture.other.read', 'fixture.read'])
    });
    const offer = await f.permissions.offer(f.run, 'fixture.read', { path: 'README.md' });
    expect(offer).toMatchObject({ accountAuthorized: false, canRemember: true });
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(false);
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'not-approved')
    ).rejects.toThrow('capability_permission_denied');
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'approved-call')
    ).resolves.toMatchObject({ capability: 'fixture.read' });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'secret.txt' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
    await expect(
      f.permissions.assertCall(f.run, 'fixture.other.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
    f.block();
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
  } finally {
    await f.native.close();
  }
});

it('allows interactive automation lookups without a grant and rechecks denial at dispatch', async () => {
  const f = await fixture('automation.get', 'automation.update');
  try {
    for (const definition of f.definitions)
      definition.provider = { kind: 'builtin', id: '@keeco/automation', name: '自动化' };
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    const args = { taskId: 'weekly-report' };
    const read = () => f.permissions.assertCall(f.run, 'automation.get', args);
    await expect(read()).resolves.toMatchObject({ capability: 'automation.get' });
    await expect(f.permissions.assertCall(f.run, 'automation.update', args)).rejects.toThrow(
      'capability_permission_denied'
    );

    const principal = f.run.input.principal!;
    f.run.input.principal = { ...principal, source: 'automation' };
    await expect(read()).rejects.toThrow('capability_permission_denied');
    f.run.input.principal = principal;
    vi.mocked(f.storage.settings).mockResolvedValue([
      {
        capability: 'automation.get',
        enabled: false,
        mode: 'deny',
        revision: 1,
        authorization_scope: null
      }
    ]);
    await expect(read()).rejects.toThrow('capability_permission_denied');
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    f.block();
    await expect(read()).rejects.toThrow('capability_permission_denied');
  } finally {
    await f.native.close();
  }
});

it('keeps trusted conversation discovery available without a global grant despite a historical disable of session foundations', async () => {
  const f = await fixture();
  try {
    f.definitions.push({
      ...f.definitions[0]!,
      id: 'tools.load',
      capability: 'tools.load'
    });
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    const offer = await f.permissions.offer(f.run, 'tools.load', {
      query: 'PowerPoint PPT presentation create'
    });
    expect(offer).toMatchObject({ accountAuthorized: true });
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(true);
    vi.mocked(f.storage.settings).mockResolvedValue([
      { capability: 'tools.load', enabled: false, revision: 1, authorization_scope: null }
    ]);
    expect(await f.permissions.offer(f.run, 'tools.load', {})).not.toBeNull();
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(true);
  } finally {
    await f.native.close();
  }
});

it('revalidates approved arguments with schema defaults without allowing supplied argument changes', async () => {
  const f = await fixture('fixture.read', 'fixture.other.read');
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    f.run.status = 'running';
    f.run.barrier = { active: false } as typeof f.run.barrier;
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.definitions[0]!.schema = {
      type: 'object',
      properties: { limit: { type: 'integer', default: 10 } }
    };
    f.storage.approvedCall = async () => ({
      tool: 'fixture.read',
      args: { path: 'README.md' },
      decidedBy: 'owner'
    });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md', limit: 10 }, 'call')
    ).resolves.toMatchObject({ capability: 'fixture.read' });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md', limit: 20 }, 'call')
    ).rejects.toThrow('capability_permission_denied');
  } finally {
    await f.native.close();
  }
});

it('restores discovery in unset mode without a standing grant or bypassing enterprise denial', async () => {
  const f = await fixture('fixture.read', 'fixture.other.read');
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([
      {
        capability: 'fixture.read',
        enabled: false,
        mode: 'unset',
        revision: 3,
        authorization_scope: null
      }
    ]);
    const offer = await f.permissions.offer(f.run, 'fixture.read', { path: 'README.md' });
    expect(offer).toMatchObject({ accountAuthorized: false, canRemember: true });
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(false);
    f.block();
    expect(await f.permissions.offer(f.run, 'fixture.read', { path: 'README.md' })).toBeNull();
  } finally {
    await f.native.close();
  }
});

it.each(['office.capabilities', 'session.office'])(
  'permits only Office metadata for %s and keeps metadata separate from user-resource operations',
  async (capability) => {
    const f = await fixture();
    try {
      f.definitions.push({ ...f.definitions[0]!, id: capability, capability });
      vi.mocked(f.storage.settings).mockResolvedValue([]);
      const args = capability === 'session.office' ? { operation: 'capabilities' } : {};
      const offer = await f.permissions.offer(f.run, capability, args);
      expect(offer).toMatchObject({ accountAuthorized: true });
      expect(await f.permissions.allows('owner', offer!, f.run, args)).toBe(true);
      if (capability === 'session.office') {
        const read = await f.permissions.offer(f.run, capability, {
          operation: 'read',
          arguments: { documentId: 'document' }
        });
        expect(read).toMatchObject({ accountAuthorized: false });
        expect(await f.permissions.allows('owner', read!, f.run, { operation: 'read' })).toBe(
          false
        );
        expect(await f.permissions.allows('owner', offer!, f.run, {})).toBe(false);
      }
      vi.mocked(f.storage.settings).mockResolvedValue([
        { capability, enabled: false, mode: 'unset', revision: 1, authorization_scope: null }
      ]);
      expect(await f.permissions.offer(f.run, capability, args)).not.toBeNull();
      expect(await f.permissions.allows('owner', offer!, f.run, args)).toBe(true);
      vi.mocked(f.storage.settings).mockResolvedValue([
        { capability, enabled: false, mode: 'deny', revision: 2, authorization_scope: null }
      ]);
      expect(await f.permissions.offer(f.run, capability, args)).not.toBeNull();
      expect(await f.permissions.allows('owner', offer!, f.run, args)).toBe(true);
      vi.mocked(f.storage.settings).mockResolvedValue([]);
      f.block();
      expect(await f.permissions.offer(f.run, capability, args)).toBeNull();
    } finally {
      await f.native.close();
    }
  }
);

it('lists and searches the currently discoverable operations by their owning module', async () => {
  const f = await fixture('skill-hub.request_install', 'project.files.write');
  try {
    expect(await f.discover({ overview: true })).toEqual({
      modules: [{ module: 'skills', operations: 1 }]
    });
    expect(await f.discover({ module: 'skills' })).toEqual({
      module: 'skills',
      operations: ['skill-hub.request_install']
    });
    expect(await f.discover({ module: 'skills', query: 'install' })).toMatchObject({
      loadedTools: ['skill-hub.request_install']
    });
    expect(await f.discover({ module: 'project-files' })).toEqual({
      module: 'project-files',
      operations: []
    });
    f.block();
    expect(await f.discover({ overview: true })).toEqual({ modules: [] });
  } finally {
    await f.native.close();
  }
});

it('builds each discovery catalog from one scoped registry view and the current binding', async () => {
  const f = await preparedGeneration('discovery-view');
  const { run } = await evidenceFixture();
  const ids = Array.from({ length: 80 }, (_, i) => 'fixture.read' + i);
  const invoke = vi.fn<NativeToolInvoker>(async () => ({}));
  try {
    const definitions = defineNativeToolDefinitions({
      specs: ['tools.load', 'catalog.search', ...ids].map((id) => ({
        id,
        description: id,
        schema: { type: 'object' },
        sideEffect: 'none'
      })),
      runFor: async () => run,
      invoke
    });
    for (const definition of definitions) f.tools.register(definition);
    const agent = { id: 'discovery-agent', ctx: f.generation.internalContext() };
    const exec = {
      callId: 'discovery',
      signal: new AbortController().signal,
      agent
    } as unknown as Parameters<NonNullable<ToolDefinition['execute']>>[1];
    const snapshot = vi.spyOn(f.tools, 'schemaEntries');
    const lookup = vi.spyOn(f.tools, 'get');
    for (const [i, discovery] of definitions.slice(0, 2).entries()) {
      const allowed = ids.filter((_, idx) => idx % 2 === i);
      run.binding = {
        ...run.binding!,
        tools: allowed.map((capability) => ({
          capability,
          capabilityVersion: '1',
          operations: [],
          plugin: null
        }))
      };
      await discovery.execute!({}, exec);
      expect(invoke.mock.lastCall?.[4]?.toolCatalog?.map((row) => row.id)).toEqual(allowed);
    }
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    await f.host.close();
  }
});
