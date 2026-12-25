import { type ModelResponse } from '@keeco/agent-runtime';
import { describe, expect, it } from 'vitest';
import {
  createPluginTarget,
  trustedPluginExecutors,
  type PluginOperationContext,
  type PluginOperationExecutor
} from '../../apps/api/src/plugin-execution.js';
import {
  AGENT,
  driveAgentRun,
  PLUGIN,
  pluginAuthorityFixture,
  pluginToolCall,
  PRINCIPAL,
  wireProbeCommand
} from './fixtures.js';

// ---------------------------------------------------------------------------
// Round-6 item 2: the core-sealed trusted plugin invocation context
// ---------------------------------------------------------------------------

describe('plugin execution target: trusted invocation context (round-6 item 2)', () => {
  /** First-party executor capturing the FULL context each handler receives. */
  function contextExecutor(
    contexts: PluginOperationContext[],
    mode: 'record' | 'park' = 'record'
  ): PluginOperationExecutor {
    return {
      pluginKey: PLUGIN.packageKey,
      version: '0.0.1',
      description: 'Round-6 trusted-context capture executor',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Query text' } }
      },
      operations: [
        {
          name: 'search.query',
          sideEffect: 'none',
          async handler(context: PluginOperationContext) {
            contexts.push(context);
            if (mode === 'park' && context.signal) {
              // Office-shaped handler: cooperative cancellation only — the
              // trusted signal is the one and only stop signal.
              const signal = context.signal;
              await new Promise<void>((_, reject) => {
                if (signal.aborted) {
                  reject(new Error('plugin operation aborted by run cancellation'));
                  return;
                }
                signal.addEventListener(
                  'abort',
                  () => reject(new Error('plugin operation aborted by run cancellation')),
                  { once: true }
                );
              });
            }
            return { results: [String(context.input['query'] ?? '')] };
          }
        }
      ]
    };
  }

  /** A model tool call whose arguments smuggle trusted-context keys. */
  const smuggledToolCall = (): ModelResponse => ({
    content: null,
    toolCalls: [
      {
        id: 'tc_r6smuggledkeys',
        name: `plugin.${PLUGIN.packageKey}`,
        arguments: JSON.stringify({
          operation: 'search.query',
          query: 'innocent query',
          actor: 'usr_attacker00001',
          tenantId: 'tenant_victim001',
          installationId: 'pi_evil00000000001',
          generation: 99
        })
      }
    ]
  });

  /** A structurally sealed invocation for direct-execute guard tests. */
  const sealedInvocation = (
    overrides: {
      attemptId?: string;
      generation?: number;
      pluginKey?: string;
      withoutTool?: boolean;
    } = {}
  ): Record<string, unknown> => ({
    attemptId: overrides.attemptId ?? 'att_r6sealed0001',
    generation: overrides.generation ?? 1,
    runId: 'run_r6sealed0001',
    ...(overrides.withoutTool
      ? {}
      : {
          tool: {
            capability: `plugin.${PLUGIN.packageKey}`,
            capabilityVersion: '0.0.1',
            operations: ['search.query'],
            plugin: {
              installationId: PLUGIN.installationId,
              installationControlVersion: 2,
              packageKey: overrides.pluginKey ?? PLUGIN.packageKey,
              packageVersion: PLUGIN.version,
              packageDigest: PLUGIN.packageDigest
            }
          }
        })
  });

  it('hands the handler the core-sealed invocation, attempt, signal and installation pin — input carries the model arguments only', async () => {
    const contexts: PluginOperationContext[] = [];
    const fixture = pluginAuthorityFixture({
      specOperations: ['search.query'],
      grantOperations: ['search.query'],
      responses: [pluginToolCall('search.query'), { content: 'context done', toolCalls: [] }],
      executor: contextExecutor(contexts)
    });
    const result = await driveAgentRun(fixture, 'r6-context-0001');
    expect(result.run.status).toBe('succeeded');
    expect(contexts.length).toBe(1);
    const context = contexts[0]!;
    // The model surface: exactly the declared user arguments.
    expect(context.operation).toBe('search.query');
    expect(context.input).toEqual({ operation: 'search.query', query: 'harness' });
    // The core-sealed invocation: run identity + principal from the binding.
    expect(context.invocation.runId).toBe(result.runId);
    expect(context.invocation.attemptId).not.toBe('');
    expect(context.invocation.principal).toMatchObject({
      tenantId: PRINCIPAL.tenantId,
      workspaceId: PRINCIPAL.workspaceId,
      subjectId: PRINCIPAL.subject.id,
      subjectKind: 'user',
      source: PRINCIPAL.source
    });
    expect(context.invocation.bindingDigest).toBe(result.run.binding?.closureDigest);
    // The sealed tool fact with the installation pin — not model JSON.
    expect(context.invocation.tool).toMatchObject({
      capability: `plugin.${PLUGIN.packageKey}`,
      capabilityVersion: '0.0.1',
      plugin: {
        installationId: PLUGIN.installationId,
        installationControlVersion: 2,
        packageKey: PLUGIN.packageKey,
        packageVersion: PLUGIN.version,
        packageDigest: PLUGIN.packageDigest
      },
      operations: ['search.query']
    });
    expect(context.installation).toEqual(context.invocation.tool?.plugin ?? null);
    // The attempt identity is the claim's, re-verified against the invocation.
    expect(context.attempt.attemptId).toBe(context.invocation.attemptId);
    expect(context.attempt.leaseGeneration).toBe(context.invocation.generation);
    // A live, un-aborted cancellation signal came from the dispatch loop.
    expect(context.signal).toBeInstanceOf(AbortSignal);
    expect(context.signal?.aborted).toBe(false);
  });

  it('refuses model arguments that set trusted-context keys (closed schema, invalid_tool_input) with zero handler runs', async () => {
    const contexts: PluginOperationContext[] = [];
    const fixture = pluginAuthorityFixture({
      specOperations: ['search.query'],
      grantOperations: ['search.query'],
      responses: [
        smuggledToolCall(),
        { content: 'done after key smuggling refusal', toolCalls: [] }
      ],
      executor: contextExecutor(contexts)
    });
    const result = await driveAgentRun(fixture, 'r6-smuggle-0001');
    // The tool call was refused by admission; the loop itself continues.
    expect(result.run.status).toBe('succeeded');
    expect(contexts).toEqual([]);
    const secondRequest = fixture.model?.requests[1];
    const receipt = secondRequest?.transcript.find((entry) => entry.role === 'tool');
    expect(receipt ? JSON.stringify(receipt) : '').toContain('invalid_tool_input');
  });

  it('refuses trusted-context keys in a hand-forged command at the execution bound (reserved_tool_argument)', async () => {
    const contexts: PluginOperationContext[] = [];
    const target = createPluginTarget([contextExecutor(contexts)]);
    const command = wireProbeCommand({
      attemptId: 'att_r6reserved001',
      capabilityId: `plugin.${PLUGIN.packageKey}`,
      input: {
        operation: 'search.query',
        query: 'q',
        actor: 'usr_attacker00001',
        invocation: sealedInvocation({ attemptId: 'att_r6reserved001' })
      }
    });
    const refused = await target.execute(command);
    expect(refused.outcome).toBe('failed');
    expect(refused.error?.code).toBe('reserved_tool_argument');
    expect(refused.error?.message).toContain('actor');
    expect(contexts).toEqual([]);
  });

  it('keeps account proofs on the sealed principal and refuses forged or mismatched proofs', async () => {
    const contexts: PluginOperationContext[] = [];
    const target = createPluginTarget([contextExecutor(contexts)]);
    const session = { kind: 'account-session', accountId: 'account', sessionId: 'session' };
    const device = {
      kind: 'device-resource',
      accountId: 'account',
      deviceId: 'device',
      generation: 1
    };
    const execute = (source: string, accountAuthentication: unknown, args = {}) =>
      target.execute(
        wireProbeCommand({
          attemptId: 'att_r6sealed0001',
          capabilityId: `plugin.${PLUGIN.packageKey}`,
          input: {
            operation: 'search.query',
            ...args,
            invocation: {
              ...sealedInvocation(),
              callId: 'call_probe0000001',
              bindingDigest: 'sealed',
              principal: {
                tenantId: PRINCIPAL.tenantId,
                workspaceId: PRINCIPAL.workspaceId,
                subjectId: PRINCIPAL.subject.id,
                subjectKind: PRINCIPAL.subject.kind,
                source,
                accountAuthentication
              }
            }
          }
        })
      );
    expect((await execute('http-session', session)).outcome).toBe('succeeded');
    expect((await execute('http-device', device)).outcome).toBe('succeeded');
    expect((await execute('http-session', device)).error?.code).toBe('invocation_mismatch');
    expect((await execute('http-device', { ...device, generation: 0 })).error?.code).toBe(
      'invocation_mismatch'
    );
    expect(
      (await execute('http-session', session, { accountAuthentication: device })).error?.code
    ).toBe('reserved_tool_argument');
    expect(contexts.map((c) => c.invocation.principal.accountAuthentication)).toEqual([
      session,
      device
    ]);
    for (const context of contexts)
      expect(context.input).not.toHaveProperty('accountAuthentication');
  });

  it('refuses a forged attempt identity (invocation_mismatch)', async () => {
    const contexts: PluginOperationContext[] = [];
    const target = createPluginTarget([contextExecutor(contexts)]);
    const command = wireProbeCommand({
      attemptId: 'att_r6forged00001',
      capabilityId: `plugin.${PLUGIN.packageKey}`,
      input: {
        operation: 'search.query',
        invocation: sealedInvocation({ attemptId: 'att_SOMEOTHERattempt' })
      }
    });
    const refused = await target.execute(command);
    expect(refused.outcome).toBe('failed');
    expect(refused.error?.code).toBe('invocation_mismatch');
    expect(contexts).toEqual([]);
  });

  it('refuses a missing sealed tool fact and a wrong packageKey pin (invocation_mismatch)', async () => {
    const contexts: PluginOperationContext[] = [];
    const target = createPluginTarget([contextExecutor(contexts)]);
    const base = wireProbeCommand({
      attemptId: 'att_r6pin0000001',
      capabilityId: `plugin.${PLUGIN.packageKey}`,
      input: {}
    });
    const noTool = await target.execute({
      ...base,
      input: {
        operation: 'search.query',
        invocation: sealedInvocation({ attemptId: base.attemptId, withoutTool: true })
      }
    });
    expect(noTool.outcome).toBe('failed');
    expect(noTool.error?.code).toBe('invocation_mismatch');
    expect(noTool.error?.message).toContain('sealed tool fact');
    const wrongPin = await target.execute({
      ...base,
      input: {
        operation: 'search.query',
        invocation: sealedInvocation({
          attemptId: base.attemptId,
          pluginKey: 'other/pkg'
        })
      }
    });
    expect(wrongPin.outcome).toBe('failed');
    expect(wrongPin.error?.code).toBe('invocation_mismatch');
    expect(wrongPin.error?.message).toContain('installation pin');
    expect(contexts).toEqual([]);
  });

  it('refuses a pre-aborted call without reaching the handler', async () => {
    const contexts: PluginOperationContext[] = [];
    const target = createPluginTarget([contextExecutor(contexts)]);
    const controller = new AbortController();
    controller.abort();
    const receipt = await target.execute(
      wireProbeCommand({
        attemptId: 'att_r6preabort001',
        capabilityId: `plugin.${PLUGIN.packageKey}`,
        input: {
          operation: 'search.query',
          invocation: sealedInvocation({ attemptId: 'att_r6preabort001' })
        }
      }),
      { signal: controller.signal }
    );
    expect(receipt.outcome).toBe('canceled');
    expect(receipt.effectReport).toMatchObject({ completed: false });
    expect(contexts).toEqual([]);
  });

  it('converges a canceled run end-to-end: signal fires, handler stops, tool receipt and run settle canceled', async () => {
    const contexts: PluginOperationContext[] = [];
    const fixture = pluginAuthorityFixture({
      specOperations: ['search.query'],
      grantOperations: ['search.query'],
      responses: [pluginToolCall('search.query')],
      executor: contextExecutor(contexts, 'park')
    });
    const submitted = await fixture.service.submit(
      { idempotencyKey: 'r6-cancel-0001', prompt: 'hello' },
      { principal: PRINCIPAL, agent: AGENT }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const dispatching = fixture.service.dispatchAll();
    // Wait until the handler is really parked on the run's signal.
    for (let tick = 0; contexts.length === 0 && tick < 400; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(contexts.length).toBe(1);
    // Cancel while the plugin operation is in flight: the ledger moves to
    // canceling, the in-flight attempt's controller aborts, the handler
    // observes the trusted signal and stops.
    const cancel = await fixture.service.cancel(submitted.run.id);
    expect(cancel.outcome).toBe('canceling');
    await dispatching;
    const run = await fixture.store.getRun(submitted.run.id);
    expect(run?.status).toBe('canceled');
    expect(contexts[0]?.signal?.aborted).toBe(true);
    const calls = await fixture.store.listCalls(submitted.run.id);
    expect(calls.some((call) => call.kind === 'tool' && call.status === 'canceled')).toBe(true);
  });

  it('production registry stays honestly empty — no plugin capability executable or declared', () => {
    expect(trustedPluginExecutors()).toEqual([]);
    const production = createPluginTarget(trustedPluginExecutors());
    expect(production.canExecute(`plugin.${PLUGIN.packageKey}`)).toBe(false);
    expect(production.describeCapability(`plugin.${PLUGIN.packageKey}`)).toBeNull();
  });
});
