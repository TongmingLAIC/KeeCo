/**
 * V35–V60 verification cases: tools, models, context and agent (handoff
 * §21.3; §27 R11 items 3/4/7). WRITTEN, NOT RUN — the unified verification
 * phase executes these.
 *
 * R11 rewrite notes (what changed and why):
 * - V35 now EXECUTES forged-argument tool requests through a real ToolRuntime
 *   and asserts the refusal result plus that neither the handler nor the
 *   trusted-context provider ever ran — constructing the args object proves
 *   nothing.
 * - V37/V38 use the real upstream arg/output gates: defineTool's compiled
 *   parameter validation for arguments, and the runtime's output-schema
 *   validation on the REAL handler return value (no prebuilt error objects).
 * - V41 proves actual overlap (two parallel-classified tools executing
 *   concurrently, max in-flight === 2) plus the fail-closed executionMode
 *   classifier matrix; the loop (dsh-agent-loop) is the exclusive-mode
 *   consumer and is exercised through the V57 path below.
 * - V42 covers real races: a mid-flight pinned-dispatch window in
 *   LiveExecutorRegistry, three DrainController outcomes (cooperative
 *   cancellation, finishes-inside-deadline, ignores-cancellation →
 *   external-unknown), and a fenced-out late receipt write refusing.
 * - V57/V60 enter the REAL generation path: a mounted HarnessBootstrap with a
 *   governed route, an in-memory RunLedgerPort, and a REAL dsh
 *   session-persistence backend — run creation, durable input delivery,
 *   exactly-once re-delivery, the model turn with intent→receipt ordering,
 *   receipt replay on an identical dispatch, session recovery through
 *   real persistence (history replays into the next turn), and the I-07/I-12
 *   generation-switch refusal. The no-generation legacy path stays as an
 *   explicit boundary case with REAL classes.
 * - V90's identity-digest determinism stays as a unit complement; the real
 *   dynamic-sync scenario lives in tests/v90-mcp-dynamic-sync.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defineTool, ToolArgsError } from '@keeco/harness/runtime/tools';
import type {
  JsonSchemaNode,
  ToolDefinition,
  ToolOutputDefinition
} from '@keeco/harness/runtime/tools';
import { SessionId } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import type { GenerateOptions, StreamChunk } from '@keeco/harness/runtime/types';
import {
  CapabilityView,
  DrainController,
  ExecutionLease,
  GenerationAdmission,
  HarnessHost,
  LateWriteError
} from '@keeco/harness';
import type { HarnessGeneration, SessionClaimInput, SessionOwnershipRecord } from '@keeco/harness';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  assembleExecutionTargets,
  defineOperationTool,
  dispatchCallId,
  mcpToolIdentity,
  planSessionRecovery,
  toolResultToReceiptFacts
} from '@keeco/execution-plane';
import type { BridgedAgentRun, GovernedInvocationInput } from '@keeco/execution-plane';
import { LiveExecutorRegistry } from '@keeco/agent-runtime';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  MemorySessionPersistence,
  ScriptedGovernedClient,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  preparedGeneration,
  stubResolver,
  delay
} from './fixtures/dsh-run-path/helpers.js';

/**
 * The trusted-context facts that must never be accepted from model arguments
 * (I-04). The production list is module-private in the execution plane; this
 * enumeration pins the CONTRACT — a production list that drops a key fails
 * here because that key's forged argument would reach the handler.
 */
const TRUSTED_CONTEXT_KEYS: readonly string[] = [
  'invocation',
  'actor',
  'principal',
  'subject',
  'subjectId',
  'subjectKind',
  'tenant',
  'tenantId',
  'workspaceId',
  'installation',
  'installationId',
  'generation',
  'leaseGeneration',
  'run',
  'runId',
  'attempt',
  'attemptId',
  'binding',
  'bindingId',
  'publication',
  'publicationId'
];

async function generationWithGrantedTools(publicationId: string, toolNames: readonly string[]) {
  const fixture = await preparedGeneration(publicationId);
  fixture.generation.internalContext().provide('approval', {
    check: async (execution) =>
      toolNames.includes(execution.name)
        ? { kind: 'allow' as const }
        : { kind: 'deny' as const, reason: 'tool outside fixture grant' },
    request: async () => {
      throw new Error('Unexpected approval request');
    }
  });
  return fixture;
}

// Shared run-path fixtures (ledger, scripted client, memory session
// persistence, generation helpers) live in tests/fixtures/dsh-run-path.
// P06: ONE physical stored log — the V57 describe's ledger and this plugin
// share the table so deliver()'s accept transaction lands in the same
// stored array the backend stats and reads back.
const persistenceBackends: MemorySessionPersistence[] = [];
const persistenceTable = new FixtureSessionTable();
const memoryPersistencePlugin = createMemoryPersistencePlugin(
  'v57-memory-persistence',
  persistenceBackends,
  persistenceTable
);

// ---------------------------------------------------------------------------
// V35 — forged trusted-context arguments are refused at the execution bound
// ---------------------------------------------------------------------------

describe('V35 — 模型参数伪造 tenant/actor/installation', () => {
  it('executing forged requests through the real ToolRuntime refuses every trusted key with the handler and context provider never run (I-04)', async () => {
    const { host, generation, tools } = await generationWithGrantedTools('pub-v35', ['secure.act']);
    try {
      const handler = vi.fn(async () => ({ ok: true }));
      // A REAL trusted invocation for the control case: the refusal loop must
      // never reach this provider, but the legitimate call legitimately does.
      const controlLease = new ExecutionLease({
        generationId: 'gen-v35',
        publicationId: 'pub-v35',
        bindingId: 'bind-v35',
        kind: 'tool'
      });
      const context = vi.fn(async () => ({
        invocation: invocationFor(
          {
            tenantId: 'tenant-v35',
            conversationId: 'conv-v35',
            runId: 'run-v35',
            runtimeSessionId: 'sess-v35',
            publicationId: 'pub-v35',
            generationId: 'gen-v35',
            writerFence: 'fence:v35-control',
            createdAt: new Date().toISOString()
          },
          'c-v35-control'
        ),
        attempt: { attemptId: 'attempt-v35-control', leaseGeneration: 1 },
        generation,
        lease: controlLease,
        signal: new AbortController().signal,
        release: async () => {}
      }));
      const executor = {
        pluginKey: 'secure',
        version: '1',
        operations: [{ name: 'act', sideEffect: 'none' as const, handler }],
        inputSchema: { properties: { note: { type: 'string' } } }
      };
      const binding = defineOperationTool(
        executor as never,
        executor.operations[0] as never,
        context
      );
      tools.register(binding.definition);
      let seq = 0;
      const run = (args: Record<string, unknown>) =>
        tools.execute({
          callId: `c-v35-${seq++}` as never,
          name: binding.definition.name,
          arguments: args,
          signal: new AbortController().signal
        });
      // EVERY trusted-context key, alone in the arguments, is refused before
      // any side effect — the tool-body error settles as an isError result.
      for (const key of TRUSTED_CONTEXT_KEYS) {
        const result = await run({ operation: 'act', [key]: 'forged' });
        expect(result.isError, `${key} must be refused`).toBe(true);
        if (result.isError) {
          expect(result.error.info?.code, `${key} refusal code`).toBe('INVALID_ARGS');
          expect(result.error.message, `${key} refusal message`).toContain(key);
        }
      }
      expect(handler).not.toHaveBeenCalled();
      expect(context).not.toHaveBeenCalled();
      // Control: clean arguments reach the handler through the SAME pipeline.
      const ok = await run({ operation: 'act', note: 'legitimate' });
      expect(ok.isError).toBe(false);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  });

  it('the definition itself rejects forged keys when invoked directly — the gate is the execution bound, not registry kindness', async () => {
    const executor = {
      pluginKey: 'secure',
      version: '1',
      operations: [{ name: 'act', sideEffect: 'none' as const, handler: async () => ({}) }],
      inputSchema: { properties: {} }
    };
    const binding = defineOperationTool(
      executor as never,
      executor.operations[0] as never,
      async () => {
        throw new Error('unreachable');
      }
    );
    let caught: unknown;
    try {
      await binding.definition.execute({ tenantId: 'forged' }, undefined as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ToolArgsError);
    expect((caught as Error).message).toMatch(/trusted-context fact/);
  });
});

// ---------------------------------------------------------------------------
// V36 — pinned dispatch never falls forward to a newer registration
// ---------------------------------------------------------------------------

describe('V36 — binding 允许的 operation 被撤回', () => {
  it('a withdrawn epoch leaves pinned dispatch refused, never falling forward', () => {
    const registry = new LiveExecutorRegistry();
    const executor = {
      pluginKey: 'k',
      version: '1',
      operations: [{ name: 'op', sideEffect: 'none' as const, handler: async () => ({}) }]
    } as never;
    const withdraw = registry.register(executor);
    const sealed = registry.snapshotEpoch;
    withdraw();
    registry.drop('k', executor);
    expect(registry.resolvePinned('k', sealed)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// V37 — general schema violations refused BEFORE the tool body (defineTool)
// ---------------------------------------------------------------------------

describe('V37 — 通用 schema 违反在执行前拒绝', () => {
  it('invalid arguments never reach the body; valid ones do (upstream compiled gate)', async () => {
    const { host, tools, generation } = await generationWithGrantedTools('pub-v37', ['v37_typed']);
    const recordedArguments: unknown[] = [];
    generation.internalContext().on('tools/result', (execution) => {
      recordedArguments.push(execution.arguments);
    });
    try {
      const body = vi.fn(async (args: { value: string }) => ({ echoed: args.value }));
      const definition = defineTool({
        name: 'v37_typed',
        description: 'typed arguments gate',
        parameters: {
          value: { type: 'string', required: true },
          count: { type: 'number' }
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: () => [{ type: 'text', text: 'ok' }]
        },
        execute: body
      });
      tools.register(definition);
      const signal = new AbortController().signal;
      const run = (args: unknown) =>
        tools.execute({
          callId: `c-v37-${Date.now()}` as never,
          name: 'v37_typed',
          arguments: args,
          signal
        });
      // missing required property
      const missing = await run({});
      expect(missing.isError).toBe(true);
      if (missing.isError) {
        expect(missing.error.info?.code).toBe('INVALID_ARGS');
        expect(missing.error.message).toMatch(/value/);
      }
      // wrong type
      const wrongType = await run({ value: 5 });
      expect(wrongType.isError).toBe(true);
      if (wrongType.isError) expect(wrongType.error.info?.code).toBe('INVALID_ARGS');
      expect(body).not.toHaveBeenCalled();
      expect(recordedArguments).toEqual([{}, { value: 5 }]);
      expect(Object.isFrozen(recordedArguments[1])).toBe(true);
      // control: valid arguments reach the body exactly once
      const valid = await run({ value: 'yes', count: 2 });
      expect(valid.isError).toBe(false);
      expect(body).toHaveBeenCalledTimes(1);
      expect(body.mock.calls[0]?.[0]).toEqual({ value: 'yes', count: 2 });
    } finally {
      await host.close();
    }
  });
});

// ---------------------------------------------------------------------------
// V38 — tool OUTPUT violating its schema (real runtime rejection)
// ---------------------------------------------------------------------------

describe('V38 — 工具输出违反 schema', () => {
  it('a real read returning a schema-violating value settles as INVALID_TOOL_OUTPUT; the receipt keeps the failure (§17.2)', async () => {
    const { host, tools } = await generationWithGrantedTools('pub-v38', [
      'v38_strict_bad',
      'v38_strict_good'
    ]);
    try {
      const strictOutput: JsonSchemaNode = {
        type: 'object' as const,
        properties: { answer: { type: 'number' } },
        required: ['answer'],
        additionalProperties: false
      };
      const bad = vi.fn(async () => ({ answer: 'not-a-number' }));
      const good = vi.fn(async () => ({ answer: 42 }));
      const badDefinition: ToolDefinition = {
        name: 'v38_strict_bad',
        description: 'strict output, violating body',
        sideEffect: 'none',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: strictOutput, render: () => [{ type: 'text', text: 'ok' }] },
        execute: bad
      };
      const goodDefinition: ToolDefinition = {
        name: 'v38_strict_good',
        description: 'strict output, conforming body',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: strictOutput, render: () => [{ type: 'text', text: 'ok' }] },
        execute: good
      };
      tools.register(badDefinition);
      tools.register(goodDefinition);
      const signal = new AbortController().signal;
      const result = await tools.execute({
        callId: 'c-v38-bad' as never,
        name: 'v38_strict_bad',
        arguments: {},
        signal
      });
      // The REAL runtime validated the handler's return against output.schema.
      expect(result.isError).toBe(true);
      if (result.isError) {
        expect(result.error.info?.code).toBe('INVALID_TOOL_OUTPUT');
        expect(result.error.message).toMatch(/invalid output/);
      }
      expect(bad).toHaveBeenCalledTimes(1);
      // The projection keeps the failure distinct from success.
      const facts = toolResultToReceiptFacts({ callId: 'c-v38-bad' as never }, result);
      expect(facts.outcome).toBe('business-failure');
      expect(facts.error?.code).toBe('INVALID_TOOL_OUTPUT');
      expect(facts.externalUnknown).toBe(false);
      // Control: a conforming value through the SAME schema succeeds.
      const control = await tools.execute({
        callId: 'c-v38-good' as never,
        name: 'v38_strict_good',
        arguments: {},
        signal
      });
      expect(control.isError).toBe(false);
      expect(toolResultToReceiptFacts({ callId: 'c-v38-good' as never }, control).outcome).toBe(
        'success'
      );
      expect(good).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  });
});

// ---------------------------------------------------------------------------
// V41 — concurrency classification and REAL parallel overlap
// ---------------------------------------------------------------------------

describe('V41 — 只读工具并发与副作用工具顺序', () => {
  it('names the cause when a call rejects with its cancel cause', async () => {
    const { host, tools } = await generationWithGrantedTools('pub-cancel', ['cancelled_read']);
    try {
      const turn = new AbortController();
      tools.register({
        name: 'cancelled_read',
        description: 'waits for its turn to end',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }]
        },
        execute: async (_args, { signal }) => {
          turn.abort({ kind: 'disposed' });
          signal.throwIfAborted();
          return 'read';
        }
      });
      const result = await tools.execute({
        callId: 'c-cancel' as never,
        name: 'cancelled_read',
        arguments: {},
        signal: turn.signal
      });
      expect(result).toMatchObject({ isError: true, error: { message: 'interrupted (disposed)' } });
    } finally {
      await host.close();
    }
  });

  it('executionMode is fail-closed: only an exact true classifies parallel', async () => {
    const { host, tools } = await preparedGeneration('pub-v41');
    try {
      const output: ToolOutputDefinition = {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'ok' }]
      };
      tools.register({
        name: 'v41_declared',
        description: 'declared concurrency-safe',
        parameters: {},
        output,
        isConcurrencySafe: () => true,
        execute: async () => ({})
      });
      tools.register({
        name: 'v41_omitted',
        description: 'no declaration',
        parameters: {},
        output,
        execute: async () => ({})
      });
      tools.register({
        name: 'v41_false',
        description: 'declared false',
        parameters: {},
        output,
        isConcurrencySafe: () => false,
        execute: async () => ({})
      });
      tools.register({
        name: 'v41_throws',
        description: 'classifier throws',
        parameters: {},
        output,
        isConcurrencySafe: () => {
          throw new Error('classifier failure');
        },
        execute: async () => ({})
      });
      tools.register({
        name: 'v41_truthy',
        description: 'truthy non-boolean return',
        parameters: {},
        output,
        isConcurrencySafe: () => 'yes' as unknown as boolean,
        execute: async () => ({})
      });
      tools.register({
        name: 'v41_args',
        description: 'per-args classification',
        parameters: {},
        output,
        isConcurrencySafe: (args: unknown) => (args as { fast?: unknown }).fast === true,
        execute: async () => ({})
      });
      const signal = new AbortController().signal;
      const mode = (name: string, args: unknown = {}) =>
        tools.executionMode({ callId: `c-v41-${name}` as never, name, arguments: args, signal });
      expect(mode('v41_declared')).toEqual({ kind: 'parallel' });
      expect(mode('v41_omitted')).toEqual({ kind: 'exclusive' });
      expect(mode('v41_false')).toEqual({ kind: 'exclusive' });
      expect(mode('v41_throws')).toEqual({ kind: 'exclusive' });
      expect(mode('v41_truthy')).toEqual({ kind: 'exclusive' });
      expect(mode('v41_args', { fast: true })).toEqual({ kind: 'parallel' });
      expect(mode('v41_args', { fast: false })).toEqual({ kind: 'exclusive' });
      expect(mode('v41_args', {})).toEqual({ kind: 'exclusive' });
    } finally {
      await host.close();
    }
  });

  it('parallel-classified tools genuinely overlap in flight (not a non-negative count)', async () => {
    const { host, tools } = await generationWithGrantedTools('pub-v41-overlap', [
      'v41_overlap_a',
      'v41_overlap_b'
    ]);
    try {
      let active = 0;
      let maxActive = 0;
      const overlapping = (name: string): ToolDefinition => ({
        name,
        description: 'overlapping body',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: () => [{ type: 'text', text: 'ok' }]
        },
        isConcurrencySafe: () => true,
        execute: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await delay(40);
          active -= 1;
          return { tool: name };
        }
      });
      tools.register(overlapping('v41_overlap_a'));
      tools.register(overlapping('v41_overlap_b'));
      const signal = new AbortController().signal;
      const [a, b] = await Promise.all([
        tools.execute({ callId: 'c-ov-a' as never, name: 'v41_overlap_a', arguments: {}, signal }),
        tools.execute({ callId: 'c-ov-b' as never, name: 'v41_overlap_b', arguments: {}, signal })
      ]);
      expect(a.isError).toBe(false);
      expect(b.isError).toBe(false);
      expect(maxActive).toBe(2);
      // Each call keeps its own durable identity for the receipt projection.
      const factsA = toolResultToReceiptFacts({ callId: 'c-ov-a' as never }, a);
      const factsB = toolResultToReceiptFacts({ callId: 'c-ov-b' as never }, b);
      expect(factsA.toolCallId).toBe('c-ov-a');
      expect(factsB.toolCallId).toBe('c-ov-b');
      expect(factsA.outcome).toBe('success');
      expect(factsB.outcome).toBe('success');
      // The exclusive side of this contract is enforced by the agent loop's
      // scheduler (dsh-agent-loop consumes tools.executionMode for group
      // dispatch); the governed loop path below exercises that consumer.
    } finally {
      await host.close();
    }
  });
});

// ---------------------------------------------------------------------------
// V42 — withdrawal/discovery races and drain races
// ---------------------------------------------------------------------------

describe('V42 — 工具卸载与发现竞态', () => {
  it('a mid-flight pinned dispatch keeps its sealed executor through withdrawal; a replacement never serves the old seal', () => {
    const registry = new LiveExecutorRegistry();
    const first = { pluginKey: 'v42k', version: '1', operations: [] } as never;
    const second = { pluginKey: 'v42k', version: '2', operations: [] } as never;
    const withdraw = registry.register(first);
    const sealed = registry.snapshotEpoch;
    // A second LIVE registration for the same key is an authority ambiguity.
    expect(() => registry.register(second)).toThrow(/second live registration/);
    // The dispatch is in flight when its owner withdraws…
    withdraw();
    expect(registry.resolve('v42k')).toBeNull();
    // …the in-flight dispatch still resolves the instance its seal covers.
    expect(registry.resolvePinned('v42k', sealed)).toBe(first);
    // The dispatch finishes; the retired instance is dropped.
    registry.drop('v42k', first);
    expect(registry.resolvePinned('v42k', sealed)).toBeNull();
    // The replacement registers cleanly after the withdrawal — but an old
    // seal NEVER falls forward onto it.
    const withdrawSecond = registry.register(second);
    expect(registry.resolve('v42k')).toBe(second);
    expect(registry.resolvePinned('v42k', sealed)).toBeNull();
    expect(registry.resolvePinned('v42k', registry.snapshotEpoch)).toBe(second);
    withdrawSecond();
  });

  it('a fenced-out writer cannot record a receipt (dual-process late write refuses and persists nothing)', async () => {
    const ledger = new MemoryRunLedger();
    const ownership: SessionClaimInput = {
      tenantId: 'tenant-v42',
      conversationId: 'conv-v42',
      runId: 'run-v42-fence',
      runtimeSessionId: 'sess-v42-fence',
      publicationId: 'pub-v42',
      generationId: 'gen-v42',
      createdAt: new Date().toISOString()
    };
    const first = await ledger.claimWriter(ownership);
    expect(first.claimed).toBe(true);
    const begin = await ledger.beginDispatch({
      ownership: { ...ownership, writerFence: first.fence },
      callId: 'call-v42-fence',
      attemptId: 'a1',
      providerOrTool: 'governed',
      kind: 'model'
    });
    expect(begin.state).toBe('new');
    // The first holder's lease ends (release or expiry); a SECOND process claims.
    await ledger.releaseWriter({
      runId: 'run-v42-fence',
      runtimeSessionId: 'sess-v42-fence',
      writerFence: first.fence
    });
    const second = await ledger.claimWriter(ownership);
    expect(second.claimed).toBe(true);
    expect(second.fence).not.toBe(first.fence);
    // The stale process's late receipt write refuses — twice: after release
    // (no live claim) and against the new holder's fence.
    const lateRecord = {
      runId: 'run-v42-fence',
      callId: 'call-v42-fence',
      attemptId: 'a2',
      providerOrTool: 'governed',
      kind: 'model' as const,
      writerFence: first.fence
    };
    // (re-claim order: release first, then claim — write against the released state)
    const stale = await ledger.releaseWriter({
      runId: 'run-v42-fence',
      runtimeSessionId: 'sess-v42-fence',
      writerFence: second.fence
    });
    void stale;
    await expect(ledger.recordReceipt(lateRecord, { outcome: 'succeeded' })).rejects.toBeInstanceOf(
      LateWriteError
    );
    const third = await ledger.claimWriter(ownership);
    expect(third.claimed).toBe(true);
    await expect(ledger.recordReceipt(lateRecord, { outcome: 'succeeded' })).rejects.toBeInstanceOf(
      LateWriteError
    );
    // Nothing the stale writer attempted persisted: the intent is still open.
    const stored = (await ledger.loadCorrelations('run-v42-fence')).find(
      (row) => row.callId === 'call-v42-fence'
    );
    expect(stored?.dispatchState).toBe('in-flight');
    expect(stored?.receipt).toBeUndefined();
  });

  it('drain closes admission synchronously, then a cooperative lease settles as cancelled', async () => {
    const admission = new GenerationAdmission();
    const controller = new DrainController(admission);
    expect(admission.tryEnter()).toBe(true);
    const lease = new ExecutionLease({
      generationId: 'g-v42',
      publicationId: 'p-v42',
      bindingId: 'b-v42',
      kind: 'tool'
    });
    controller.track(lease);
    void (async () => {
      await new Promise<void>((resolve) => {
        if (lease.cancellation.signal.aborted) return resolve();
        lease.cancellation.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await lease.release();
      admission.leave();
    })();
    const drainPromise = controller.drain({
      reason: 'v42-cooperative',
      deadlineMs: 120,
      cancelGraceMs: 500
    });
    // Admission is closed the moment drain begins — no new lease can start.
    expect(admission.isClosed).toBe(true);
    expect(admission.tryEnter()).toBe(false);
    const report = await drainPromise;
    expect(report.deadlineExceeded).toBe(true);
    expect(report.outcome).toBe('cancelled');
    expect(report.cancelledLeases).toContain(lease.token.value);
    expect(report.unknownLeases).toEqual([]);
    expect(admission.inFlightCount).toBe(0);
  });

  it('work finishing inside the deadline drains clean — released-and-untracked is not "cancelled"', async () => {
    const admission = new GenerationAdmission();
    const controller = new DrainController(admission);
    expect(admission.tryEnter()).toBe(true);
    const lease = new ExecutionLease({
      generationId: 'g-v42',
      publicationId: 'p-v42',
      bindingId: 'b-v42',
      kind: 'tool'
    });
    controller.track(lease);
    void (async () => {
      await delay(60);
      await lease.release();
      admission.leave();
      controller.untrack(lease);
    })();
    const report = await controller.drain({
      reason: 'v42-finishes',
      deadlineMs: 400,
      cancelGraceMs: 100
    });
    expect(report.deadlineExceeded).toBe(false);
    expect(report.outcome).toBe('drained');
    expect(report.cancelledLeases).toEqual([]);
    expect(report.unknownLeases).toEqual([]);
    expect(admission.inFlightCount).toBe(0);
  });

  it('a lease that ignores cancellation classifies external-unknown — never presumed exited (I-09)', async () => {
    const admission = new GenerationAdmission();
    const controller = new DrainController(admission);
    expect(admission.tryEnter()).toBe(true);
    const lease = new ExecutionLease({
      generationId: 'g-v42',
      publicationId: 'p-v42',
      bindingId: 'b-v42',
      kind: 'tool'
    });
    controller.track(lease);
    let releaseStuck: (() => void) | undefined;
    const stuck = new Promise<void>((resolve) => {
      releaseStuck = resolve;
    });
    void (async () => {
      await stuck;
      await lease.release();
      admission.leave();
    })();
    const report = await controller.drain({
      reason: 'v42-stuck',
      deadlineMs: 100,
      cancelGraceMs: 60
    });
    expect(report.outcome).toBe('external-unknown');
    expect(report.deadlineExceeded).toBe(true);
    expect(report.unknownLeases).toEqual([lease.token.value]);
    expect(report.inFlightAtDeadline).toBeGreaterThan(0);
    // Hygiene: settle the stuck body afterwards; admission really did close.
    releaseStuck?.();
    await delay(20);
    expect(admission.inFlightCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// V51 — external-unknown receipt projection (kept; production path in the
// plugin-target suites — this pins the projection contract)
// ---------------------------------------------------------------------------

describe('V51 — 已发生外部效果但结果未知', () => {
  it('external-unknown stays distinct and non-retryable in receipt facts', () => {
    const facts = toolResultToReceiptFacts(
      { callId: 'c-51' as never },
      {
        isError: true,
        error: {
          message: 'MCP tools/call has no observable terminal state (unknown)',
          info: { name: 'mcp', code: 'EXTERNAL_UNKNOWN' }
        },
        content: []
      }
    );
    expect(facts.outcome).toBe('unknown');
    expect(facts.externalUnknown).toBe(true);
    expect(facts.error?.retryable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// V57 — recovery dispositions
// ---------------------------------------------------------------------------

describe('V57 — 会话恢复处置（C10.14）', () => {
  it('the durable record plus the claim CAS verdict decide the disposition — never a silent re-route', () => {
    const record: SessionOwnershipRecord = {
      tenantId: 'tenant-recover',
      conversationId: 'conv-recover',
      runId: 'run-recover',
      runtimeSessionId: 'sess-recover',
      publicationId: 'pub-recover',
      generationId: 'gen-recover',
      writerFence: 'fence:holder:a',
      createdAt: new Date().toISOString()
    };
    const holder = { claimed: true, fence: 'fence:holder:a' } as const;
    expect(planSessionRecovery(record, new Set(['pub-recover']), holder)).toEqual({
      kind: 'resumable',
      record
    });
    // The CAS refused: the live holder's fence is the verdict — a stale
    // writer must not advance the session.
    expect(
      planSessionRecovery(record, new Set(['pub-recover']), {
        claimed: false,
        fence: '(refused)',
        currentFence: 'fence:holder:b'
      })
    ).toMatchObject({ kind: 'writer-conflict', currentFence: 'fence:holder:b' });
    // The mapping pins a publication this claim does not serve.
    expect(planSessionRecovery(record, new Set<string>(), holder)).toMatchObject({
      kind: 'publication-missing'
    });
    // No durable mapping: an honest fresh create, never a guessed resume.
    expect(planSessionRecovery(null, new Set<string>(), holder)).toMatchObject({
      kind: 'create'
    });
  });
});

// ---------------------------------------------------------------------------
// V57/V60 — the REAL generation agent path
// ---------------------------------------------------------------------------

describe('V57/V60 — 有真实 generation 的 Agent 路径（创建/输入/循环/终态/恢复/代次切换）', () => {
  const ledger = new MemoryRunLedger({ table: persistenceTable });
  const client = new ScriptedGovernedClient(ledger.events);
  const generate = client.generate.bind(client);
  vi.spyOn(client, 'generate').mockImplementation(async (request) => {
    if (request.invocation?.runId === 'run-v57') {
      const row = ledger
        .correlationsOf('run-v57')
        .find((entry) => entry.callId === request.invocation?.callId);
      expect(row?.modelInput?.entry?.phase).toBe('entered');
    }
    return generate(request);
  });
  const resolverInputs: GovernedInvocationInput[] = [];
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'v57-owner' });
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
  const ownership = {
    tenantId: 'tenant-v57',
    conversationId: 'conv-v57',
    runId: 'run-v57',
    runtimeSessionId: 'sess-v57',
    publicationId: 'pub-v57',
    generationId: 'gen-v57',
    createdAt: new Date().toISOString()
  };
  const agentOptions = { provider: 'governed', model: 'v57-model' };
  let generation: HarnessGeneration;
  let run: BridgedAgentRun | undefined;

  beforeAll(async () => {
    // F02.1: the durable run row an entry's accept leaves — pending with a
    // null seal (the 'legacy-or-bridge' identity). The bridge's atomic claim
    // performs the pending → running transition; without a seeded row the
    // claim refuses not-found, exactly like the PG ledger.
    ledger.seedRun('run-v57');
    generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-v57',
      ownerId: 'v57-owner',
      entries: [{ id: 'e-persist', name: 'v57-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([['v57-memory-persistence', memoryPersistencePlugin]])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'V57 governed fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        resolverInputs.push(input);
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
  });

  afterAll(async () => {
    // After the generation-switch case the surviving bridged run belongs to a
    // disposed generation; its teardown noise is not this suite's assertion.
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it('creates the run through the bridge path and seals publication + fresh writer fence', async () => {
    const selection = await orchestrator.selectOrCreate({ ownership, agentOptions, resume: false });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('V57: expected the bridge path');
    run = selection.run;
    expect(selection.publicationId).toBe('pub-v57');
    expect(selection.generationId).toBe(generation.id);
    expect(orchestrator.bridgedRunIds()).toContain('run-v57');
    const bound = await ledger.resolveRunForSession('sess-v57');
    expect(bound?.runId).toBe('run-v57');
    expect(bound?.writerFence).toMatch(/^fence:/);
    expect(run.ownership.writerFence).toBe(bound?.writerFence);
    // F02.1: the claim itself performed the legal transition, with its event
    // — initializeRun never ran (the legacy loop is excluded from this run).
    expect(ledger.runFacts('run-v57')?.status).toBe('running');
    expect(ledger.events).toContain('run:started:run-v57');
  });

  it('delivers a governed turn: durable input → model intent → provider dispatch → durable receipt → terminal state', async () => {
    if (!run) throw new Error('V57: creation case must run first');
    expect(await orchestrator.deliver('run-v57', 'input-1', 'Run the governed turn')).toBe(true);
    await run.whenIdle();
    // Exactly one provider call for one delivered input.
    expect(client.calls.length).toBe(1);
    const call = client.calls[0]!;
    expect(call.invocation?.runId).toBe('run-v57');
    expect(call.invocation?.principal.source).toBe('trusted-local');
    // The durable correlation settled completed with a replayable receipt.
    const correlation = ledger
      .correlationsOf('run-v57')
      .find((row) => row.callId.startsWith('dsh:sess-v57:'));
    expect(correlation).toBeDefined();
    if (!correlation) throw new Error('V57: missing model correlation');
    expect(correlation.kind).toBe('model');
    expect(correlation.callId).toMatch(/^dsh:sess-v57:boundary:\d+$/);
    expect(correlation.modelInput?.entry).toMatchObject({ phase: 'entered', attempts: 1 });
    expect(correlation.dispatchState).toBe('completed');
    expect(correlation.receipt?.outcome).toBe('succeeded');
    const result = correlation.receipt?.result as { text?: string } | undefined;
    expect(result?.text).toContain('governed reply');
    expect(correlation.receipt?.usage?.totalTokens).toBe(8);
    // Intent was written BEFORE the provider call, and the receipt BEFORE the
    // loop consumed the final result.
    const trace = ledger.events;
    const beginAt = trace.indexOf(`begin:new:${correlation.callId}`);
    const providerAt = trace.indexOf('provider');
    const receiptAt = trace.indexOf(`receipt:${correlation.callId}`);
    expect(beginAt).toBeGreaterThanOrEqual(0);
    expect(providerAt).toBeGreaterThan(beginAt);
    expect(receiptAt).toBeGreaterThan(providerAt);
    // The input is durably recorded, ACCEPTED (its user/message event landed
    // in the stored log — the P06 handoff), and processed (fenced receipt).
    expect(ledger.inputState('run-v57', 'input-1')).toEqual({
      created: true,
      accepted: true,
      processed: true
    });
    // Identity came from the trusted resolver, never from the model arguments.
    expect(
      resolverInputs.some(
        (input) =>
          input.sessionId === 'sess-v57' &&
          input.provider === 'governed' &&
          input.model === 'v57-model'
      )
    ).toBe(true);
  });

  it('re-delivering the same durable input id is a no-op — no second provider call (R01.3)', async () => {
    const before = client.calls.length;
    expect(await orchestrator.deliver('run-v57', 'input-1', 'Run the governed turn')).toBe(true);
    await run?.whenIdle();
    expect(client.calls.length).toBe(before);
    expect(ledger.inputState('run-v57', 'input-1')).toEqual({
      created: true,
      accepted: true,
      processed: true
    });
  });

  it('V60: an identical re-dispatch replays the durable receipt without a provider call', async () => {
    // A second session's probe goes straight through llm.stream: the durable
    // dispatch hook must deduplicate on the deterministic call identity.
    // F03.1: dispatch rights come from the in-process HOLD registry — the
    // orchestrator's claim-time ownership. A bare ledger.claimWriter writes
    // the mapping but registers no hold, so the durable hook rightly treats
    // the probe as not run-driven and passes it through (a stale process
    // must never borrow the new holder's fence). The probe session is held
    // the way production holds it: through selectOrCreate.
    ledger.seedRun('run-v60');
    const probeSelection = await orchestrator.selectOrCreate({
      ownership: {
        tenantId: 'tenant-v57',
        conversationId: 'conv-v60',
        runId: 'run-v60',
        runtimeSessionId: 'sess-v60',
        publicationId: 'pub-v57',
        generationId: 'gen-v60',
        createdAt: new Date().toISOString()
      },
      agentOptions,
      resume: false
    });
    expect(probeSelection.path).toBe('bridge');
    if (probeSelection.path !== 'bridge') throw new Error('V60: expected the bridge path');
    const llm = generation.internalContext().get('llm') as {
      stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    };
    const probe = (): GenerateOptions => ({
      provider: 'governed',
      model: 'v57-model',
      sessionId: SessionId('sess-v60'),
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: 'governed probe' }],
          source: { kind: 'user' }
        })
      ] as never
    });
    const consume = async (): Promise<StreamChunk[]> => {
      const chunks: StreamChunk[] = [];
      for await (const chunk of llm.stream(probe())) chunks.push(chunk);
      return chunks;
    };
    await consume(); // first dispatch: intent + provider call + receipt
    const callsAfterFirst = client.calls.length;
    const resolversAfterFirst = resolverInputs.length;
    expect(callsAfterFirst).toBe(2); // the V57 turn plus this probe
    // Second identical dispatch: the recorded receipt replays.
    const replayed = await consume();
    expect(client.calls.length).toBe(callsAfterFirst); // no provider call
    expect(resolverInputs.length).toBe(resolversAfterFirst); // adapter never reached
    expect(JSON.stringify(replayed)).toContain('governed reply');
    expect(replayed.some((chunk) => chunk.type === 'usage')).toBe(true);
    const finish = replayed.find((chunk) => chunk.type === 'finish') as
      { reason?: { kind?: string } } | undefined;
    expect(finish?.reason?.kind).toBe('stop');
    const correlation = ledger.correlationsOf('run-v60')[0]!;
    expect(correlation.dispatchState).toBe('completed');
  });

  it('recovers the session through REAL persistence: history replays into the next turn', async () => {
    // Release the live run; the persisted event log survives the live registry.
    await orchestrator.release('run-v57');
    expect(orchestrator.bridgedRunIds()).not.toContain('run-v57');
    const backend = persistenceBackends[persistenceBackends.length - 1]!;
    const snapshot = await backend.stat(SessionId('sess-v57'));
    expect(snapshot).toBeDefined();
    expect(snapshot?.eventCount ?? 0).toBeGreaterThan(0);
    // Re-bridge under a fresh writer fence with resume NOT forced: the
    // durable mapping (which survives releaseWriter, as agent_session_mappings
    // does) is what decides RESUME — a crashed run's next claimant replays
    // the persisted log through the REAL persistence protocol instead of
    // dead-locking on registry.create's existing-id refusal.
    const selection = await orchestrator.selectOrCreate({ ownership, agentOptions, resume: false });
    expect(selection.path).toBe('bridge');
    if (selection.path !== 'bridge') throw new Error('V57: expected the bridge path on resume');
    run = selection.run;
    // F02.1: the takeover claim adopted the released mapping WITHOUT a second
    // pending → running transition — the row was already running.
    expect(ledger.runFacts('run-v57')?.status).toBe('running');
    expect(ledger.events.filter((event) => event === 'run:started:run-v57').length).toBe(1);
    const bound = await ledger.resolveRunForSession('sess-v57');
    expect(bound?.writerFence).toMatch(/^fence:/);
    expect(await orchestrator.deliver('run-v57', 'input-2', 'Continue after recovery')).toBe(true);
    await run.whenIdle();
    // One new provider call for the recovered turn (turn + probe + this).
    expect(client.calls.length).toBe(3);
    const last = client.calls[client.calls.length - 1]!;
    // The ORIGINAL input survived recovery and reached the next request.
    expect(JSON.stringify(last.transcript)).toContain('Run the governed turn');
    expect(ledger.inputState('run-v57', 'input-2')).toEqual({
      created: true,
      accepted: true,
      processed: true
    });
  });

  it('refuses a generation switch while a bridged run is live (I-07/I-12)', async () => {
    expect(orchestrator.bridgedRunIds()).toContain('run-v57');
    const released = await bootstrap.releaseDefault({ deadlineMs: 2_000 });
    expect(released === null || released.released).toBe(true);
    await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-v57b',
      ownerId: 'v57-owner',
      entries: [],
      moduleResolver: stubResolver
    });
    // The run still pins pub-v57 — and the refusal comes from the LIVE-RUNS
    // guard, which fires even before the publication compare (ensureBridge
    // runs first), so even a matching publicationId would refuse here.
    await expect(
      orchestrator.selectOrCreate({ ownership, agentOptions, resume: false })
    ).rejects.toThrow(/I-07\/I-12/);
  });
});

// ---------------------------------------------------------------------------
// V57 boundary — no generation mounted: the legacy loop owns the run
// ---------------------------------------------------------------------------

describe('V57 — 无 generation 的边界（legacy 路径）', () => {
  it('an unmounted process serves no run through the bridge (one-loop rule, real classes)', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'worker', ownerId: 'v57-boundary' });
    const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger: new MemoryRunLedger() });
    try {
      const selection = await orchestrator.selectOrCreate({
        ownership: {
          tenantId: 'tenant-boundary',
          conversationId: 'conv-boundary',
          runId: 'run-boundary',
          runtimeSessionId: 'sess-boundary',
          publicationId: 'pub-boundary',
          generationId: 'gen-boundary',
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'p', model: 'm' },
        resume: false
      });
      expect(selection.path).toBe('legacy');
      if (selection.path === 'legacy') expect(selection.reason).toMatch(/no harness generation/);
      expect(orchestrator.bridgedRunIds()).toEqual([]);
      // No bridged run exists: delivery reports false, nothing is fabricated.
      expect(await orchestrator.deliver('run-boundary', 'input-1', 'text')).toBe(false);
    } finally {
      await orchestrator.dispose();
      await bootstrap.close();
    }
  });
});

// ---------------------------------------------------------------------------
// V90 — identity digest determinism (unit complement; the real dynamic-sync
// scenario lives in tests/v90-mcp-dynamic-sync.test.ts)
// ---------------------------------------------------------------------------

describe('V90 — MCP 工具 schema 动态变化', () => {
  it('identity digest changes when the schema changes (new capability identity)', () => {
    const before = mcpToolIdentity({
      name: 't',
      description: 'd',
      inputSchema: { type: 'object' }
    });
    const after = mcpToolIdentity({
      name: 't',
      description: 'd',
      inputSchema: { type: 'object', properties: { x: { type: 'string' } } }
    });
    expect(before).not.toBe(after);
    const same = mcpToolIdentity({ name: 't', description: 'd', inputSchema: { type: 'object' } });
    expect(same).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// V35b — canonical execution-target order (kept)
// ---------------------------------------------------------------------------

describe('V35b — assembleExecutionTargets 统一顺序', () => {
  it('published targets must be distinct, trusted, non-model', () => {
    const fakeModel = {
      id: 'echo',
      generate: async () => ({ content: '', toolCalls: [] })
    } as never;
    const rogue = {
      id: 'rogue',
      kind: 'local-trusted' as const,
      trusted: true,
      canExecute: (id: string) => id === 'model.generate',
      describeCapability: () => null,
      execute: async () => ({}) as never
    };
    const targets = assembleExecutionTargets({ modelClient: fakeModel });
    expect(targets[0]!.id).toBe('local-trusted');
    expect(() =>
      assembleExecutionTargets({ modelClient: fakeModel, publishedTargets: [rogue as never] })
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// V44-class — capability view projection (kept)
// ---------------------------------------------------------------------------

describe('V44-class — capability view projection', () => {
  it('the view reads the live registry, holding no second executor map', async () => {
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'pub-v-capview',
      entries: [],
      moduleResolver: stubResolver
    });
    const view = new CapabilityView(generation);
    expect(view.list()).toHaveLength(0);
    expect(view.providers()).toEqual([]);
    await host.close();
  });
});

// dispatch call ids stay deterministic per request shape (recovery idempotency
// basis for the V60 replay case above).
describe('V57 — dispatch 身份确定性', () => {
  it('dispatch call ids are deterministic per request shape (recovery idempotency)', () => {
    // The documented identity basis is the FULL message content — two turns
    // with different content must never collide, and the same content must
    // derive the same id after a rebuild. (Message ids alone carry no
    // idempotency: the mapper hashes content, not transport identity.)
    const message = (text: string) =>
      [{ id: 'm1' as never, content: [{ type: 'text', text }] }] as never;
    const base: Parameters<typeof dispatchCallId>[0] = {
      provider: 'p',
      model: 'm',
      messages: message('first governed turn'),
      sessionId: 's1' as never
    };
    const a = dispatchCallId(base);
    const b = dispatchCallId({ ...base, messages: message('first governed turn') });
    const different = dispatchCallId({ ...base, messages: message('second governed turn') });
    expect(a).toBe(b);
    expect(a).not.toBe(different);
  });
});
