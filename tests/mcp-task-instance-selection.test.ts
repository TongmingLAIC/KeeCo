import { expect, it, vi } from 'vitest';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { ExecutionBinding, RunRecord } from '@keeco/agent-runtime';
import type { InstalledMcpReadyComponent } from '@keeco/protocol-mcp';
import { standardMcpPluginKey } from '@keeco/protocol-mcp';
import {
  AgentRunBridge,
  CapabilityPermissions,
  HarnessBootstrap,
  startMcpDshToolSync
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { documentModelOutputWriter } from '../packages/execution-plane/src/model-media.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver
} from './fixtures/dsh-run-path/helpers.js';

const name = 'mcp.example.server.search';
function instance(
  subjectId: string,
  field: string,
  tenantId = 'tenant'
): InstalledMcpReadyComponent {
  return {
    tenantId,
    installationId: newEntityId(),
    controlVersion: 1,
    principal: {
      tenantId,
      workspaceId: 'workspace',
      subjectKind: 'user',
      subjectId,
      source: 'http-session'
    },
    packageKey: 'example',
    packageDigest: 'revision',
    componentId: 'server',
    componentName: 'Server',
    tools: [
      {
        name: 'search',
        capabilityId: 'fixture:search',
        description: `${subjectId} private description`,
        inputSchema: {
          type: 'object',
          properties: { [field]: { type: 'string' } },
          required: [field],
          additionalProperties: false
        }
      }
    ]
  };
}
function binding(component: InstalledMcpReadyComponent): ExecutionBinding {
  return {
    principal: {
      tenantId: component.tenantId,
      workspaceId: 'workspace',
      subject: { kind: 'user', id: component.principal!.subjectId },
      source: 'http-session',
      delegatedBy: null
    },
    tools: [
      {
        capability: `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`,
        operations: ['search'],
        sessionPluginProduct: {
          sourceNamespace: 'fixture',
          packageKey: component.packageKey,
          name: 'Archive ' + component.installationId
        },
        plugin: {
          installationId: component.installationId,
          packageKey: component.packageKey,
          packageDigest: component.packageDigest,
          installationControlVersion: component.controlVersion,
          provider: {
            kind: 'package',
            protocol: 'mcp',
            sourceId: component.installationId,
            sourceRevisionId: component.componentId
          }
        }
      }
    ]
  } as unknown as ExecutionBinding;
}

it('scopes discovery, validation and execution to each task binding; withdrawal never falls back', async () => {
  const first = instance('alice', 'query'),
    second = instance('alice', 'term'),
    stranger = instance('bob', 'secret');
  let components = [stranger, first, second];
  const table = new FixtureSessionTable(),
    ledger = new MemoryRunLedger({ table });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'selection-test' });
  const runs = new Map<string, RunRecord>();
  const outcome = (state: string, result: unknown) => ({
    replay: false,
    record: {
      id: newEntityId(),
      state,
      failure: state === 'refused' ? 'invalid_arguments' : null,
      sendAttempts: state === 'refused' ? 0 : 1,
      wireRequestIds: ['private-wire-id'],
      cancelRequested: false,
      result
    }
  });
  const call = vi.fn(async (_invocation: unknown) => outcome('succeeded', { content: [] }));
  const published: unknown[] = [];
  const sync = startMcpDshToolSync({
    owner: { readyComponents: () => components, call } as never,
    writeMedia: documentModelOutputWriter({
      publish: async (principal, attachment) => {
        published.push({ principal, attachment });
        return attachment;
      },
      read: async () => {
        throw new Error('unused');
      }
    }),
    register: (definitions) => host.registerCapabilityTools(definitions),
    pollMs: 0,
    runFor: async (input) => {
      const run = runs.get(input.runtimeSessionId!);
      if (!run) throw new Error('no run');
      return run;
    }
  });
  const generation = await host.mount({
    role: 'api',
    ownerId: 'selection-test',
    publicationId: 'selection-test',
    entries: [{ id: 'persistence', name: 'persistence' }],
    moduleResolver: fixtureResolver(
      new Map([['persistence', createMemoryPersistencePlugin('persistence', [], table)]])
    )
  });
  const bridge = new AgentRunBridge(generation, ledger);
  async function start(
    selected: InstalledMcpReadyComponent,
    mutate?: (b: ExecutionBinding) => ExecutionBinding,
    parentAgent?: Agent
  ) {
    const runId = newEntityId(),
      sessionId = newEntityId();
    ledger.seedRun(runId);
    const sealed = mutate?.(binding(selected)) ?? binding(selected);
    const record = {
      id: runId,
      tenantId: selected.tenantId,
      workspaceId: 'workspace',
      binding: sealed,
      leaseGeneration: 1,
      input: { principal: sealed.principal }
    } as unknown as RunRecord;
    runs.set(sessionId, record);
    return bridge.start({
      executionBinding: sealed,
      ...(parentAgent ? { parentAgent } : {}),
      ownership: {
        tenantId: selected.tenantId,
        runId,
        conversationId: sessionId,
        runtimeSessionId: sessionId,
        publicationId: 'selection-test',
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'unused', model: 'unused' },
      resume: false
    });
  }
  try {
    const a = await start(first),
      b = await start(second),
      other = await start(stranger);
    const tools = generation.internalContext().tools;
    expect(tools.definitions(a.agent).filter((t) => t.name === name)).toHaveLength(1);
    expect(tools.get(name, a.agent)?.parameters).toEqual(first.tools[0]!.inputSchema);
    expect(tools.get(name, b.agent)?.parameters).toEqual(second.tools[0]!.inputSchema);
    expect(tools.get(name, b.agent)?.description).toContain('Archive ' + second.installationId);
    expect(tools.get(name, b.agent)?.description).not.toContain(first.installationId);
    expect(tools.get(name, other.agent)?.description).toContain('bob');
    const execute = (agent: typeof a.agent, args: Record<string, unknown>) =>
      tools.execute({
        name,
        arguments: args,
        signal: new AbortController().signal,
        callId: newEntityId() as never,
        agent
      });
    const firstResult = await execute(b.agent, { term: 'correct' });
    expect(firstResult).toMatchObject({
      isError: true,
      error: { message: 'tool_approval_unavailable' }
    });
    expect(call).not.toHaveBeenCalled();
    // This protocol fixture explicitly grants its one tool to its own runs.
    // Actual installation/binding checks still run below; no model is invoked.
    generation.internalContext().provide('approval', {
      check: async (execution) =>
        execution.name === name && runs.has(execution.agent?.id ?? '')
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: 'outside MCP selection fixture grant' },
      request: async () => {
        throw new Error('No interactive approval expected in this protocol fixture');
      }
    });
    expect((await execute(b.agent, { term: 'correct' })).isError).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![0]).toMatchObject({
      tool: { plugin: { installationId: second.installationId } }
    });
    components.reverse();
    sync.resync();
    expect((await execute(a.agent, { query: 'still first' })).isError).toBe(false);
    expect(call.mock.calls[1]![0]).toMatchObject({
      tool: { plugin: { installationId: first.installationId } }
    });
    const forged = await start(second, (b) => ({
      ...b,
      principal: { ...b.principal, subject: { kind: 'user', id: 'bob' } }
    }));
    expect(tools.get(name, forged.agent)).toBeUndefined();
    const noOperation = await start(second, (b) => ({
      ...b,
      tools: b.tools.map((t) => ({ ...t, operations: [] }))
    }));
    expect(tools.get(name, noOperation.agent)).toBeUndefined();
    const wrongWorkspace = await start(second, (b) => ({
      ...b,
      principal: { ...b.principal, workspaceId: 'other' }
    }));
    expect(tools.get(name, wrongWorkspace.agent)).toBeUndefined();
    const permissions = new CapabilityPermissions({} as never, host.capabilityCatalog.list);
    const selectedDefinition = (component: InstalledMcpReadyComponent) =>
      permissions.definition(name, { binding: binding(component) } as RunRecord);
    expect(host.capabilityCatalog.list(name)).toEqual(
      host.capabilityCatalog.list().filter((entry) => entry.id === name)
    );
    expect(selectedDefinition(first)).toMatchObject({ schema: first.tools[0]!.inputSchema });
    expect(selectedDefinition(second)).toMatchObject({ schema: second.tools[0]!.inputSchema });
    expect(selectedDefinition(stranger)?.description).toContain('bob');
    expect(
      permissions.definition(name, {
        binding: {
          ...binding(first),
          principal: { ...binding(first).principal, workspaceId: 'other' }
        }
      } as RunRecord)
    ).toBeUndefined();
    const own = permissions.definitionsFor([{ id: 'alice', tenantId: 'tenant' }]);
    expect(own).toHaveLength(1);
    expect(JSON.stringify(own)).not.toContain('bob');
    expect(own[0]!.instances).toHaveLength(2);
    expect(permissions.definitionsFor([{ id: 'nobody', tenantId: 'tenant' }])).toHaveLength(0);
    components = [first, stranger];
    sync.resync();
    expect(selectedDefinition(second)).toBeUndefined();
    expect(selectedDefinition(first)).toMatchObject({ schema: first.tools[0]!.inputSchema });
    expect((await execute(b.agent, { term: 'withdrawn' })).isError).toBe(true);
    expect(call).toHaveBeenCalledTimes(2);
    const withdrawn = await start(second);
    expect(tools.get(name, withdrawn.agent)).toBeUndefined();
    expect((await execute(a.agent, { query: 'unaffected' })).isError).toBe(false);
    // Reconnect the same sealed installation, without rebinding the running task.
    components.push(second);
    sync.resync();
    expect(selectedDefinition(second)).toMatchObject({ schema: second.tools[0]!.inputSchema });
    expect((await execute(b.agent, { term: 'reconnected' })).isError).toBe(false);
    const child = await start(second, undefined, a.agent);
    expect(tools.get(name, child.agent)?.parameters).toEqual(second.tools[0]!.inputSchema);
    expect((await execute(child.agent, { term: 'child uses its own binding' })).isError).toBe(
      false
    );
    expect(call.mock.calls.at(-1)![0]).toMatchObject({
      tool: { plugin: { installationId: second.installationId } }
    });
    const receipt = () => ledger.correlationsOf(b.ownership.runId).at(-1)?.receipt;
    call.mockResolvedValueOnce(
      outcome('tool-error', {
        isError: true,
        _meta: { trace: 'private-meta' },
        content: [
          { type: 'text', text: 'bad field: external side effect state unknown' },
          { type: 'image', mimeType: 'image/png', data: 'YWJj' }
        ],
        structuredContent: { field: 'term' }
      })
    );
    const failed = await execute(b.agent, { term: 'invalid' });
    expect(failed).toMatchObject({
      isError: true,
      error: { message: 'MCP tool reported an error.', info: { code: 'MCP_TOOL_ERROR' } },
      content: [
        { type: 'text', text: expect.stringContaining('bad field') },
        { type: 'image', attachment: { mimeType: 'image/png', byteSize: 3 } }
      ]
    });
    expect(published).toMatchObject([{ principal: { tenantId: 'tenant', userId: 'alice' } }]);
    expect(JSON.stringify(failed)).toContain('structuredContent');
    expect(JSON.stringify(failed)).not.toMatch(/YWJj|private-wire-id|private-meta/);
    expect(receipt()).toMatchObject({ outcome: 'failed', result: { content: failed.content } });
    call.mockRejectedValueOnce(
      Object.assign(new Error('owner rejected'), { content: failed.content })
    );
    expect((await execute(b.agent, { term: 'forged' })).content).toEqual([
      { type: 'text', text: 'Error: owner rejected' }
    ]);
    call.mockResolvedValueOnce(outcome('refused', null));
    expect(await execute(b.agent, { term: 'rejected' })).toMatchObject({
      isError: true,
      error: { info: { code: 'MCP_REFUSED' } }
    });
    expect(receipt()?.outcome).toBe('failed');
    call.mockResolvedValueOnce(outcome('unknown', null));
    expect(await execute(b.agent, { term: 'interrupted' })).toMatchObject({
      isError: true,
      error: { info: { code: 'EXTERNAL_UNKNOWN' } }
    });
    expect(receipt()?.outcome).toBe('external-unknown');
    // Configuration drift still cannot rebind an existing task to a new generation.
    components = components.map((c) => (c === second ? { ...c, controlVersion: 2 } : c));
    sync.resync();
    expect(selectedDefinition(second)).toBeUndefined();
    expect((await execute(b.agent, { term: 'old generation' })).isError).toBe(true);
  } finally {
    sync.stop();
    await bridge.dispose();
    await host.close();
  }
});
