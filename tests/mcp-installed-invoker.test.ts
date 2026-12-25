import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executionReceiptSchema, type ExecutionCommand } from '@keeco/contracts';
import {
  createPluginTarget,
  executionValueDigest,
  type PluginExecutionTarget
} from '@keeco/agent-runtime';
import {
  createMcpPluginExecutor,
  createMcpPluginExecutorResolver,
  mapMcpOutcome
} from '../apps/api/src/mcp-invoker.js';
import { standardMcpPluginKey } from '../apps/api/src/standard-mcp-catalog.js';
import {
  registerTrustedPluginExecutor,
  trustedPluginExecutors,
  unregisterTrustedPluginExecutorInstance
} from '../apps/api/src/plugin-execution.js';
import {
  MCP_OPERATION_KEY,
  mcpInterfaceSchemaDigest,
  type McpCallOutcome
} from '@keeco/protocol-mcp';
import { declaration, operationCatalog } from './fixtures/mcp-installed/operations.js';
import { newEntityId } from '@keeco/ids';
import {
  OPERATOR_SECRET,
  PACKAGE_KEY,
  activate,
  actor,
  approveConnection,
  buildSupply,
  harness,
  installPackage,
  invocationFor,
  loopbackPeer,
  snapshotOf,
  until,
  type Harness,
  type LoopbackPeer
} from './fixtures/mcp-installed/helpers.js';

const CAPABILITY = `plugin.${PACKAGE_KEY}`;

/** The command E01 dispatch derives for a sealed `plugin.<packageKey>` binding. */
function commandFor(
  invocation: ReturnType<typeof invocationFor>,
  operation: string,
  args: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
  capability = CAPABILITY
): ExecutionCommand {
  return {
    callId: `call_${invocation.callId.replace(/[^A-Za-z0-9]/g, '')}00000001`,
    attemptId: invocation.attemptId,
    leaseGeneration: invocation.generation,
    capabilityId: capability,
    capabilityVersion: '1.0.0',
    idempotencyKey: `${invocation.callId}:${invocation.attemptId}`,
    deadlineMs: 5_000,
    authorization: {
      tenantId: invocation.principal.tenantId,
      workspaceId: invocation.principal.workspaceId,
      subject: invocation.principal.subjectId,
      grants: []
    },
    target: { id: 'plugin-platform', kind: 'local-trusted' },
    input: {
      operation,
      ...(args === undefined ? {} : { arguments: args }),
      ...extra,
      invocation: { ...invocation, tool: { ...invocation.tool, capability } }
    }
  };
}

describe('MCP plugin executor: PluginExecutionTarget → InstalledMcpOwner → loopback SDK peer', () => {
  let peer: LoopbackPeer;
  let h: Harness;
  let target: PluginExecutionTarget;
  let runtime: ReturnType<typeof createMcpPluginExecutor>;
  beforeEach(async () => {
    peer = await loopbackPeer();
    h = harness({ limits: { timeoutMs: 400 } });
    runtime = createMcpPluginExecutor({ owner: h.owner, pluginKey: PACKAGE_KEY });
    target = createPluginTarget([runtime.executor]);
  });
  afterEach(async () => {
    await runtime.close().catch(() => undefined);
    await peer.close();
  });

  it('declares nothing before activation and projects the active server catalog afterwards', async () => {
    expect(target.canExecute(CAPABILITY)).toBe(true);
    expect(runtime.executor.operations).toEqual([]);
    const idle = target.describeCapability(CAPABILITY)!;
    const idleSchema = idle.inputSchema!;
    expect(idle.sideEffect).toBe('none');
    expect(
      (idleSchema['properties'] as Record<string, { enum: string[] }>)['operation']!.enum
    ).toEqual([]);
    await activate(h, peer);
    const live = target.describeCapability(CAPABILITY)!;
    const liveSchema = live.inputSchema!;
    expect(live.sideEffect).toBe('external-unknown');
    expect(liveSchema['additionalProperties']).toBe(false);
    expect(
      (liveSchema['properties'] as Record<string, { enum: string[] }>)['operation']!.enum
    ).toEqual([
      'confirm',
      'echo',
      'error',
      'hang',
      'unapproved',
      'whoami',
      'resource.list',
      'resource.read'
    ]);
    expect(liveSchema['required']).toEqual(['arguments', 'operation']);
    expect(runtime.executor.operations.every((op) => op.sideEffect === 'external-unknown')).toBe(
      true
    );
  });

  it('rejects incomplete, contradictory or model-addressable reconciliation declarations before caching them', async () => {
    const { row, revision } = await activate(h, peer);
    const original = h.owner.readyComponents()[0]!;
    const [submit, confirm, lookup] = operationCatalog();
    for (const catalog of [
      [submit, confirm],
      [submit, { ...lookup, annotations: { readOnlyHint: false } }],
      [submit, { ...lookup, _meta: { [MCP_OPERATION_KEY]: { ...declaration, check: true } } }],
      [submit, { ...lookup, inputSchema: { ...lookup!.inputSchema, required: [] } }],
      [
        submit,
        {
          ...lookup,
          inputSchema: {
            ...lookup!.inputSchema,
            properties: { orderId: { type: 'string' }, inputDigest: { type: 'string' } }
          }
        }
      ],
      [
        submit,
        { ...confirm, _meta: { [MCP_OPERATION_KEY]: { ...declaration, checkTool: 'different' } } },
        lookup
      ]
    ]) {
      peer.catalog = catalog;
      await expect(
        h.owner.listTools(invocationFor(row, revision), original.componentId)
      ).rejects.toThrow(/operation/);
      expect(h.owner.readyComponents()[0]!.tools).toEqual(original.tools);
    }
  });

  it('resolves an operation only for its sealed MCP installation and forwards workflow facts without model input', async () => {
    peer.catalog = operationCatalog();
    const { row, revision } = await activate(h, peer);
    const component = h.owner.readyComponents()[0]!;
    const capability = 'plugin.' + standardMcpPluginKey(PACKAGE_KEY, component.componentId);
    const dynamic = createPluginTarget([], undefined, [createMcpPluginExecutorResolver(h.owner)]);
    const base = invocationFor(row, revision, {
      operations: component.tools.map((tool) => tool.name)
    });
    const tool = {
      ...base.tool!,
      capability,
      plugin: {
        ...base.tool!.plugin!,
        provider: {
          definitionRevisionDigest: revision.digest,
          providerRevisionId: component.componentId,
          providerRevisionDigest: revision.digest,
          kind: 'package' as const,
          protocol: 'mcp' as const,
          sourceId: row.id,
          sourceRevisionId: component.componentId,
          sourceRevisionDigest: revision.digest,
          interfaceSchemaDigest: mcpInterfaceSchemaDigest(component.tools),
          policyDigest: revision.digest
        }
      }
    };
    const projected = dynamic.describeCapability(capability)!;
    expect(projected.wrappedArguments).toBe(true);
    expect(projected.businessOperationForTool!(tool, 'submit')).toEqual(declaration);
    expect(projected.businessOperationForTool!(tool, 'lookup')).toEqual({
      ...declaration,
      check: true
    });
    expect(
      projected.businessOperationForTool!(
        { ...tool, plugin: { ...tool.plugin, installationId: newEntityId() } },
        'lookup'
      )
    ).toBeUndefined();
    const args = { orderId: 'order-2' };
    const businessOperation = {
      operationId: newEntityId(),
      inputDigest: executionValueDigest(args)
    };
    const command = (operation: string) =>
      commandFor({ ...base, tool, callId: newEntityId() }, operation, args, {}, capability);
    const proof = { ...businessOperation, status: 'not_applied', noLateEffect: true };
    peer.handleTool = (name, meta) => ({
      content: [],
      ...(name === 'confirm' ? { isError: true } : {}),
      structuredContent: {
        [MCP_OPERATION_KEY]: {
          ...(meta[MCP_OPERATION_KEY] as object),
          status: 'not_applied',
          noLateEffect: true
        }
      }
    });
    let refused = false;
    expect(
      (
        await dynamic.execute(command('submit'), {
          notDispatched: () => {
            refused = true;
          }
        })
      ).outcome
    ).toBe('failed');
    expect(refused).toBe(true);
    expect(peer.calls).toHaveLength(0);
    const write = command('submit');
    expect((await dynamic.execute(write, { businessOperation })).outcome).toBe('succeeded');
    expect(
      (
        await dynamic.execute(write, {
          businessOperation: { ...businessOperation, operationId: newEntityId() }
        })
      ).outcome
    ).toBe('failed');
    expect((await dynamic.execute(command('confirm'), { businessOperation })).outcome).toBe(
      'external-unknown'
    );
    let recorded: unknown;
    expect(
      (
        await dynamic.execute(command('lookup'), {
          businessOperation,
          operationEvidence: (value) => {
            recorded = value;
          }
        })
      ).outcome
    ).toBe('succeeded');
    expect(recorded).toEqual(proof);
    expect(peer.calls.map((call) => call.name)).toEqual(['submit', 'confirm', 'lookup']);
  });

  it('executes a sealed operation through the real target and returns the observed MCP result', async () => {
    const { revision, row } = await activate(h, peer);
    const invocation = invocationFor(row, revision);
    const receipt = await target.execute(commandFor(invocation, 'echo', { value: 'hello' }));
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.effectReport).toEqual({ sideEffect: 'external-unknown', completed: true });
    expect(receipt.output).toMatchObject({ state: 'succeeded', replay: false, sendAttempts: 1 });
    expect(JSON.stringify(receipt.output)).toContain('hello');
    expect(() => executionReceiptSchema.parse(receipt)).not.toThrow();
    expect(peer.calls).toEqual([{ name: 'echo', arguments: { value: 'hello' } }]);
    // The peer's observed tool error is an observed result too, flagged as such.
    const failed = await target.execute(
      commandFor(
        invocationFor(row, revision, { callId: 'err', attemptId: 'att_err000001' }),
        'error',
        {}
      )
    );
    expect(failed.outcome).toBe('succeeded');
    expect(failed.output).toMatchObject({ state: 'tool-error', isError: true });
    // Redaction survives the mapping: the operator secret never rides on a receipt.
    const who = await target.execute(
      commandFor(
        invocationFor(row, revision, { callId: 'who', attemptId: 'att_who000001' }),
        'whoami',
        {}
      )
    );
    expect(who.outcome).toBe('succeeded');
    expect(JSON.stringify(who)).not.toContain(OPERATOR_SECRET);
    expect(JSON.stringify(who)).toContain('[REDACTED]');
  });

  it('projects exact package components dynamically and removes the capability when ownership ends', async () => {
    const dynamic = createPluginTarget([], 'dynamic-mcp', [
      createMcpPluginExecutorResolver(h.owner)
    ]);
    const componentId = buildSupply(peer.url).components[0]!.id;
    const pluginKey = standardMcpPluginKey(PACKAGE_KEY, componentId);
    const capability = `plugin.${pluginKey}`;
    expect(dynamic.canExecute(capability)).toBe(false);

    const { revision, row } = await activate(h, peer);
    expect(dynamic.canExecute(capability)).toBe(true);
    const base = invocationFor(row, revision, {
      callId: 'dynamic',
      attemptId: 'att_dynamic0001'
    });
    const invocation = {
      ...base,
      tool: {
        ...base.tool!,
        capability,
        plugin: {
          ...base.tool!.plugin!,
          provider: {
            definitionRevisionDigest: revision.digest,
            providerRevisionId: componentId,
            providerRevisionDigest: revision.digest,
            kind: 'package' as const,
            protocol: 'mcp' as const,
            sourceId: row.id,
            sourceRevisionId: componentId,
            sourceRevisionDigest: revision.digest,
            interfaceSchemaDigest: revision.digest,
            policyDigest: revision.digest
          }
        }
      }
    };
    const receipt = await dynamic.execute(
      commandFor(invocation, 'echo', { value: 'dynamic component' }, {}, capability)
    );
    expect(receipt.outcome).toBe('succeeded');
    expect(JSON.stringify(receipt.output)).toContain('dynamic component');

    await h.service.revoke(actor, row.id, row.controlVersion, 'owner released');
    expect(dynamic.canExecute(capability)).toBe(false);
  });

  it('maps a persistent unknown outcome to an external-unknown receipt and never re-sends it', async () => {
    const { revision, row } = await activate(h, peer);
    const invocation = invocationFor(row, revision, {
      callId: 'hang',
      attemptId: 'att_hang000001'
    });
    const receipt = await target.execute(commandFor(invocation, 'hang', {}));
    expect(receipt.outcome).toBe('external-unknown');
    expect(receipt.error).toMatchObject({ code: 'external_unknown' });
    expect(receipt.error?.message).toContain('no observable terminal state');
    expect(receipt.effectReport).toBeUndefined();
    expect(receipt.output).toMatchObject({ state: 'unknown', sendAttempts: 1, replay: false });
    expect(() => executionReceiptSchema.parse(receipt)).not.toThrow();
    expect(peer.calls.filter((c) => c.name === 'hang')).toHaveLength(1);
    // A re-dispatch of the same attempt observes the persisted uncertainty; nothing is sent again.
    const again = await target.execute(commandFor(invocation, 'hang', {}));
    expect(again.outcome).toBe('external-unknown');
    expect(again.output).toMatchObject({ state: 'unknown', replay: true });
    expect(peer.calls.filter((c) => c.name === 'hang')).toHaveLength(1);
    // Cancellation after the send is still unknown (the peer may have acted), never "canceled".
    const controller = new AbortController();
    const cancelled = invocationFor(row, revision, {
      callId: 'cancel',
      attemptId: 'att_cancel000001'
    });
    const pending = target.execute(commandFor(cancelled, 'hang', {}), {
      signal: controller.signal
    });
    await until(() => peer.calls.filter((c) => c.name === 'hang').length === 2);
    controller.abort();
    const late = await pending;
    expect(late.outcome).toBe('external-unknown');
    expect(late.output).toMatchObject({ state: 'unknown', cancelRequested: true });
  });

  it('refuses before any send: revoked grant, unbound tool, model-forged trusted keys, bad arguments', async () => {
    const { revision, row } = await activate(h, peer);
    const before = peer.calls.length;
    h.mcpPermission.allowed = false;
    const denied = await target.execute(
      commandFor(
        invocationFor(row, revision, { callId: 'denied', attemptId: 'att_denied000001' }),
        'echo',
        {
          value: 'x'
        }
      )
    );
    expect(denied.outcome).toBe('failed');
    expect(denied.error?.code).toBe('mcp_not_authorized');
    expect(denied.effectReport).toEqual({ sideEffect: 'external-unknown', completed: false });
    h.mcpPermission.allowed = true;
    const forged = await target.execute(
      commandFor(
        invocationFor(row, revision, { callId: 'forged', attemptId: 'att_forged000001' }),
        'echo',
        {
          value: 'x'
        },
        { installationId: 'someone-else' }
      )
    );
    expect(forged.outcome).toBe('failed');
    expect(forged.error?.code).toBe('reserved_tool_argument');
    const missing = await target.execute(
      commandFor(
        invocationFor(row, revision, { callId: 'missing', attemptId: 'att_missing000001' }),
        'echo',
        undefined
      )
    );
    expect(missing.outcome).toBe('failed');
    expect(missing.error?.code).toBe('mcp_arguments_invalid');
    const unapproved = await target.execute(
      commandFor(
        invocationFor(row, revision, {
          callId: 'unapproved',
          attemptId: 'att_unapproved000001',
          operations: ['not-advertised']
        }),
        'not-advertised',
        {}
      )
    );
    expect(unapproved.outcome).toBe('failed');
    expect(unapproved.error?.code).toBe('plugin_operation_revoked');
    // A stale pin (previous control version) is refused by the platform fence, not by this adapter.
    const stale = await target.execute(
      commandFor(
        invocationFor(row, revision, {
          callId: 'stale',
          attemptId: 'att_stale000001',
          controlVersion: row.controlVersion - 1
        }),
        'echo',
        { value: 'x' }
      )
    );
    expect(stale.outcome).toBe('failed');
    expect(stale.error?.code).toBe('mcp_tool_not_bound');
    expect(peer.calls.length).toBe(before);
  });

  it('platform revoke removes the operations and later dispatches are refused; close suspends and resume serves again', async () => {
    const { revision, row } = await activate(h, peer);
    await h.service.revoke(actor, row.id, row.controlVersion, 'operator decision');
    expect(runtime.executor.operations).toEqual([]);
    const receipt = await target.execute(
      commandFor(
        invocationFor(row, revision, { callId: 'after-revoke', attemptId: 'att_rv000001' }),
        'echo',
        {
          value: 'x'
        }
      )
    );
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('plugin_operation_revoked');
    expect(await peer.connections()).toBe(0);
    // Fresh installation, then a clean process restart: the new executor resumes the suspended binding.
    const next = await installPackage(h, buildSupply(peer.url), { install: 'install-2' });
    await approveConnection(h, next.row, next.revision, peer.url);
    next.row = await h.service.enable(actor, next.row.id, next.row.controlVersion);
    expect(runtime.executor.operations.map((op) => op.name)).toContain('echo');
    await runtime.close();
    expect(
      snapshotOf(h)
        .bindings.map((b) => b.state)
        .sort()
    ).toEqual(['released', 'suspended']);
    const b = harness({
      limits: { timeoutMs: 400 },
      platformStore: h.platformStore,
      installedStore: h.installedStore,
      intents: h.intents,
      secrets: h.secrets,
      artifacts: h.artifacts
    });
    const restarted = createMcpPluginExecutor({ owner: b.owner, pluginKey: PACKAGE_KEY });
    try {
      expect(restarted.executor.operations).toEqual([]);
      const resumed = await restarted.resume();
      expect(resumed.failed).toEqual([]);
      expect(resumed.resumed).toHaveLength(1);
      const receiptB = await createPluginTarget([restarted.executor]).execute(
        commandFor(
          invocationFor(next.row, next.revision, { callId: 'b', attemptId: 'att_b000001' }),
          'echo',
          {
            value: 'after restart'
          }
        )
      );
      expect(receiptB.outcome).toBe('succeeded');
    } finally {
      await restarted.close();
    }
  });

  it('registers with the production registry exactly once and refuses to shadow itself', () => {
    const registered = trustedPluginExecutors().length;
    try {
      registerTrustedPluginExecutor(runtime.executor);
      expect(trustedPluginExecutors()).toHaveLength(registered + 1);
      expect(trustedPluginExecutors().at(-1)).toBe(runtime.executor);
      // B03 registry semantics: re-registering the SAME instance is a no-op
      // (the registry keeps one live owner per key); a DIFFERENT executor at
      // the same key is the shadow refusal.
      expect(() => registerTrustedPluginExecutor(runtime.executor)).not.toThrow();
      expect(() =>
        registerTrustedPluginExecutor({ ...runtime.executor, version: '2.0.0' })
      ).toThrow(/already registered/);
      expect(() =>
        createMcpPluginExecutor({ owner: null as never, pluginKey: PACKAGE_KEY })
      ).toThrow(/real InstalledMcpOwner/);
    } finally {
      unregisterTrustedPluginExecutorInstance(runtime.executor);
    }
    expect(trustedPluginExecutors()).toHaveLength(registered);
  });

  it('mapMcpOutcome: only observed terminal states are records; refused throws; everything else is declared unknown', () => {
    const base = {
      id: 'i',
      identity: 'x',
      scope: ['t', 'w', 'user', 's'],
      connectionId: 'c',
      connectionRevision: 'r',
      runId: 'run',
      callId: 'call',
      attemptId: 'att',
      generation: 1,
      requestDigest: 'd',
      createdAt: 'now',
      sendAttempts: 1,
      wireRequestIds: [1],
      round: 0,
      cancelRequested: false,
      result: null,
      failure: null,
      updatedAt: 'now'
    };
    const outcome = (
      state: McpCallOutcome['record']['state'],
      failure: string | null = null
    ): McpCallOutcome => ({
      replay: false,
      record: { ...base, state, failure }
    });
    expect(mapMcpOutcome(outcome('succeeded'))).toMatchObject({ state: 'succeeded' });
    expect(mapMcpOutcome(outcome('tool-error'))).toMatchObject({
      state: 'tool-error',
      isError: true
    });
    expect(() => mapMcpOutcome(outcome('refused', 'not_authorized'))).toThrow(
      'mcp_refused:not_authorized'
    );
    for (const state of ['unknown', 'sent', 'input-required', 'intended'] as const) {
      const mapped = mapMcpOutcome(outcome(state, 'unobserved_attempt')) as {
        reason?: string;
        detail?: unknown;
      };
      expect(mapped.reason).toContain(state);
      expect(mapped.detail).toMatchObject({ state });
      // Not a plain record: the branded declaration has no `state` at its top level.
      expect('state' in mapped).toBe(false);
    }
  });
});
