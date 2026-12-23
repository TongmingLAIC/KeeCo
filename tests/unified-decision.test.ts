import { approveFixtureTools } from './helpers/fixture-tool-approval.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence
} from '@keeco/plugin-platform';
import {
  DecisionService,
  HarnessHost,
  ModuleResolver,
  createDecisionProviderPlugin,
  SessionDecisionStore,
  TOOL_EXECUTION_DECISION,
  decisionRequestDigest,
  foldInputProcessing,
  readSessionDecisions,
  reviewToolExecution,
  type DecisionPolicy,
  type DecisionProvider,
  type DecisionRequest
} from '@keeco/harness';
import { SessionId } from '@keeco/harness/runtime/session';
import { LlmAdapter, resolveRetryPolicy } from '@keeco/harness/runtime/models';
import {
  createUserMessage,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk
} from '@keeco/harness/runtime/types';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(
  database?: SqliteDatabase,
  decision = true,
  decisionGuard?: (scope?: object) => Promise<boolean>
) {
  const host = new HarnessHost();
  cleanup.push(() => host.close());
  const generation = await host.prepare({
    decision,
    ...(decisionGuard && { decisionGuard }),
    publicationId: newEntityId(),
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' }),
    ...(database
      ? {
          sessionPersistence: createSessionPersistencePlugin(
            exclusiveFileSessionPersistence(database)
          )
        }
      : {})
  });
  const ctx = generation.internalContext();
  if (database && decision) {
    const rules: DecisionProvider = {
      id: 'test.rules',
      version: '1',
      kind: 'rule',
      evaluate: async () => ({ status: 'resolved', choice: 'allow' })
    };
    ctx.decision.registerProvider(rules);
    ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(rules));
  }

  approveFixtureTools(ctx, 'effect');
  const create = () =>
    ctx.agents.create({
      sessionId: SessionId(newEntityId()),
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
  return { host, generation, ctx, create };
}

function policy(provider: DecisionProvider, extra: Partial<DecisionPolicy> = {}): DecisionPolicy {
  return {
    version: '1',
    provider: { id: provider.id, version: provider.version },
    mode: 'enforce',
    timeoutMs: 200,
    ...extra
  };
}

function request(occurrence = 'tool:example:1:scope'): DecisionRequest {
  return {
    point: TOOL_EXECUTION_DECISION,
    turn: 1,
    step: 1,
    occurrence,
    candidates: ['allow', 'ask', 'deny'],
    state: { facts: { tool: 'example', verified: true } }
  };
}

function provider(evaluate: DecisionProvider['evaluate'], version = '1'): DecisionProvider {
  return {
    id: 'test.decider',
    version,
    kind: 'learned',
    model: { revision: version, featureSchemaVersion: '1' },
    evaluate
  };
}

class ScriptedAdapter extends LlmAdapter {
  calls = 0;
  constructor(readonly script: (call: number, options: GenerateOptions) => StreamChunk[]) {
    super();
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    for (const chunk of this.script(++this.calls, options)) yield chunk;
  }
}
function answer(text = 'done'): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } }
  ];
}
function tool(id = 'external-call', args = '{}'): StreamChunk[] {
  const name = 'effect';
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    {
      type: 'tool-call-delta',
      index: 0,
      id: ToolCallId(id),
      name,
      argumentsDelta: args
    },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: ToolCallId(id), name, arguments: args }
    },
    { type: 'finish', reason: { kind: 'tool-calls' } }
  ];
}

describe('ctx.decision contracts, plugins and receipts', () => {
  it('cancels pending review on service unload and keeps the same agent running', async () => {
    const h = await fixture();
    await h.host.activate(h.generation, { publicationId: h.generation.publicationId });
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<{ status: 'resolved'; choice: 'allow' }>();
    const reviewer = provider(({ signal }) => {
      started.resolve(signal);
      return late.promise;
    });
    h.ctx.decision.registerProvider(reviewer);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(reviewer, { timeoutMs: 5000 }));
    const a = await h.create();
    const model = new ScriptedAdapter(() => answer());
    h.ctx.llm.registerAdapter(['fixture'], model);
    const ask = async () => {
      a.agent.followup(
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
      );
      await a.agent.whenIdle();
      expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'completed' } }
      });
    };
    await ask();
    const events = () =>
      a.agent.session.workingEvents().filter((e) => e.type.startsWith('decision/'));
    expect(events().map((e) => e.type)).toEqual(['decision/bound']);
    const pending = reviewToolExecution(
      a.agent,
      {
        callId: 'write',
        authorityDigest: 'authority',
        approvalRevision: 1,
        facts: { tool: 'write' }
      },
      new AbortController().signal
    );
    const active = await started.promise;
    const [service] = [...h.ctx.registry.get(DecisionService)!.fibers];
    await service!.dispose();
    expect(active.aborted).toBe(true);
    late.resolve({ status: 'resolved', choice: 'allow' });
    expect((await pending).choice).toBe('ask');
    expect(h.ctx.get('decision')).toBeUndefined();
    expect(h.generation.healthIssues()).toEqual([]);
    const history = events();
    await ask();
    expect(model.calls).toBe(2);
    expect(events()).toEqual(history);
    expect(readSessionDecisions(h.ctx, a.agent.session)).toMatchObject([
      { outcome: { status: 'failed', reason: 'decision_provider_unloaded' } }
    ]);
    await a.dispose();
  });

  it('blocks execution if the active plugin cannot persist its binding before dispatch', async () => {
    const h = await fixture();
    const model = new ScriptedAdapter(() => answer());
    h.ctx.llm.registerAdapter(['fixture'], model);
    const a = await h.create();
    const removeFailure = h.ctx.on('session/flush', (session) => {
      if (session.workingEvents().at(-1)?.type === 'decision/bound')
        throw new Error('storage failure');
    });
    a.agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    );
    await a.agent.whenIdle();
    removeFailure();
    expect(model.calls).toBe(0);
    expect(JSON.stringify(a.agent.session.workingEvents())).toContain(
      'decision_binding_not_durable'
    );
  });

  it('deduplicates concurrent requests, rejects changed inputs and separates sessions', async () => {
    const h = await fixture();
    const evaluate = vi.fn(async () => ({ status: 'resolved' as const, choice: 'allow' }));
    const p = provider(evaluate);
    h.ctx.decision.registerProvider(p);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p));
    const a = await h.create();
    const b = await h.create();
    const signal = new AbortController().signal;
    const [one, two] = await Promise.all([
      h.ctx.decision.evaluate(a.agent.session, request(), signal),
      h.ctx.decision.evaluate(a.agent.session, request(), signal)
    ]);
    expect(one).toEqual(two);
    expect(one.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(evaluate).toHaveBeenCalledTimes(1);
    await expect(
      h.ctx.decision.evaluate(
        a.agent.session,
        { ...request(), state: { facts: { tool: 'example', verified: false } } },
        signal
      )
    ).rejects.toThrow('decision_request_conflict');
    await h.ctx.decision.evaluate(b.agent.session, request(), signal);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('pins versions for an existing session while new sessions adopt an updated policy', async () => {
    const h = await fixture();
    const p1 = provider(async () => ({ status: 'resolved', choice: 'allow' }));
    const p2 = provider(async () => ({ status: 'resolved', choice: 'ask' }), '2');
    const remove = h.ctx.decision.registerProvider(p1);
    h.ctx.decision.registerProvider(p2);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p1));
    const old = await h.create();
    await h.ctx.decision.pin(old.agent.session);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p2, { version: '2' }));
    const fresh = await h.create();
    const signal = new AbortController().signal;
    expect(
      (await h.ctx.decision.evaluate(old.agent.session, request(), signal)).outcome
    ).toMatchObject({ choice: 'allow' });
    expect(
      (await h.ctx.decision.evaluate(fresh.agent.session, request(), signal)).outcome
    ).toMatchObject({ choice: 'ask' });
    remove();
    await expect(
      h.ctx.decision.evaluate(old.agent.session, request('next'), signal)
    ).rejects.toThrow('decision_provider_version_unavailable');
  });

  it('owns provider registration and cancellation through a real Cordis plugin', async () => {
    const h = await fixture();
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const p = provider(async () => {
      started();
      return new Promise(() => {});
    });
    const fiber = h.ctx.plugin(createDecisionProviderPlugin(p));
    await fiber;
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p, { timeoutMs: 1000 }));
    const a = await h.create();
    const pending = h.ctx.decision.evaluate(
      a.agent.session,
      request(),
      new AbortController().signal
    );
    await entered;
    await fiber.dispose();
    expect((await pending).outcome).toEqual({
      status: 'failed',
      reason: 'decision_provider_unloaded'
    });
    await expect(
      h.ctx.decision.evaluate(a.agent.session, request('later'), new AbortController().signal)
    ).rejects.toThrow('decision_provider_version_unavailable');
  });

  it('does not dispatch until intent is durable and does not resurrect a removed policy', async () => {
    const h = await fixture();
    const evaluate = vi.fn(async () => ({ status: 'resolved' as const, choice: 'allow' }));
    const p = provider(evaluate);
    h.ctx.decision.registerProvider(p);
    const removeOld = h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p));
    const removeNew = h.ctx.decision.configure(
      TOOL_EXECUTION_DECISION,
      policy(p, { version: '2' })
    );
    removeOld();
    removeNew();
    const a = await h.create();
    await h.ctx.decision.pin(a.agent.session);
    expect(
      new SessionDecisionStore(h.ctx, a.agent.session)
        .read()
        .bindings.find((binding) => binding.point.id === TOOL_EXECUTION_DECISION)?.policy.provider
        .id
    ).toBe('keeco.session-tool-review');
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p));
    const b = await h.create();
    await h.ctx.decision.pin(b.agent.session);
    const removeFailure = h.ctx.on('session/flush', () => {
      throw new Error('isolated_storage_failure');
    });
    await expect(
      h.ctx.decision.evaluate(b.agent.session, request(), new AbortController().signal)
    ).rejects.toThrow('isolated_storage_failure');
    expect(evaluate).not.toHaveBeenCalled();
    removeFailure();
  });

  it('checks the live scope before and after reading a pending human response', async () => {
    const scope = {};
    let active = true;
    const h = await fixture(undefined, true, async (candidate) => active && candidate === scope);
    let reads = 0;
    const reviewer: DecisionProvider = {
      id: 'test.human',
      version: '1',
      kind: 'human',
      async evaluate() {
        if (++reads === 1)
          return {
            status: 'pending',
            reason: 'human_review',
            expiresAt: new Date(Date.now() + 60_000).toISOString()
          };
        if (reads === 2) active = false;
        return { status: 'resolved', choice: 'allow' };
      }
    };
    const service = h.ctx.decision;
    service.registerProvider(reviewer);
    service.configure(TOOL_EXECUTION_DECISION, policy(reviewer));
    const { session } = (await h.create()).agent;
    const signal = new AbortController().signal;
    const { id } = await service.evaluate(session, request(), signal, scope);
    await expect(service.refreshHuman(session, id, signal)).rejects.toThrow('decision_unavailable');
    expect(reads).toBe(1);
    await expect(service.refreshHuman(session, id, signal, scope)).rejects.toThrow(
      'decision_unavailable'
    );
    expect(service.records(session)[0]?.outcome?.status).toBe('pending');
    active = true;
    await expect(service.refreshHuman(session, id, signal, scope)).resolves.toMatchObject({
      outcome: { status: 'resolved', choice: 'allow' }
    });
  });

  it('expires pending decisions without invoking the provider again', async () => {
    const h = await fixture();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const evaluate = vi.fn(async () => ({
      status: 'pending' as const,
      reason: 'human_review',
      expiresAt
    }));
    const p = provider(evaluate);
    h.ctx.decision.registerProvider(p);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p));
    const a = await h.create();
    const signal = new AbortController().signal;
    await h.ctx.decision.evaluate(a.agent.session, request(), signal);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) + 1);
    try {
      expect(
        (await h.ctx.decision.evaluate(a.agent.session, request(), signal)).outcome?.status
      ).toBe('expired');
      expect(evaluate).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['illegal-choice', 'bad-probabilities', 'timeout', 'abstain', 'pending'] as const)(
    'records %s without manufacturing approval',
    async (mode) => {
      const h = await fixture();
      const p = provider(async () => {
        if (mode === 'timeout') return new Promise(() => {});
        if (mode === 'abstain') return { status: 'abstained', reason: 'insufficient_evidence' };
        if (mode === 'pending')
          return {
            status: 'pending',
            reason: 'human_review',
            expiresAt: new Date(Date.now() + 60_000).toISOString()
          };
        return {
          status: 'resolved',
          choice: mode === 'illegal-choice' ? 'delete-all' : 'allow',
          ...(mode === 'bad-probabilities'
            ? {
                uncertainty: {
                  kind: 'distribution' as const,
                  probabilities: { allow: 0.8, ask: 0.8, deny: 0 }
                }
              }
            : {})
        };
      });
      h.ctx.decision.registerProvider(p);
      h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p, { timeoutMs: 10 }));
      const a = await h.create();
      const result = await h.ctx.decision.evaluate(
        a.agent.session,
        request(),
        new AbortController().signal
      );
      expect(result.outcome?.status).toBe(
        mode === 'abstain' ? 'abstained' : mode === 'pending' ? 'pending' : 'failed'
      );
      await expect(
        h.ctx.decision.markApplied(a.agent.session, result.id, 'allow', a.agent.session.seq - 1)
      ).rejects.toThrow('decision_not_applicable');
    }
  );

  it('bounds the authority recheck after a provider answers and never applies a late allow', async () => {
    const h = await fixture();
    const recheck = Promise.withResolvers<boolean>();
    const p = provider(async () => {
      vi.spyOn(h.ctx.decision, 'enabled').mockImplementationOnce(() => recheck.promise);
      return { status: 'resolved', choice: 'allow' };
    });
    h.ctx.decision.registerProvider(p);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p, { timeoutMs: 20 }));
    const a = await h.create();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = h.ctx.decision.evaluate(
      a.agent.session,
      request(),
      new AbortController().signal
    );
    try {
      await vi.advanceTimersByTimeAsync(21);
      expect(h.ctx.decision.records(a.agent.session)[0]?.outcome).toEqual({
        status: 'failed',
        reason: 'decision_timed_out'
      });
    } finally {
      vi.useRealTimers();
      recheck.resolve(true);
    }
    const result = await pending;
    await expect(
      h.ctx.decision.markApplied(a.agent.session, result.id, 'allow', a.agent.session.seq - 1)
    ).rejects.toThrow('decision_not_applicable');
  });

  it('records caller cancellation and ignores a provider response arriving after timeout', async () => {
    const h = await fixture();
    let reply!: (value: { status: 'resolved'; choice: string }) => void;
    const p = provider(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    );
    h.ctx.decision.registerProvider(p);
    h.ctx.decision.configure(TOOL_EXECUTION_DECISION, policy(p, { timeoutMs: 10 }));
    const a = await h.create();
    const result = await h.ctx.decision.evaluate(
      a.agent.session,
      request(),
      new AbortController().signal
    );
    reply({ status: 'resolved', choice: 'allow' });
    await Promise.resolve();
    expect(h.ctx.decision.records(a.agent.session)[0]?.outcome).toEqual({
      status: 'failed',
      reason: 'decision_timed_out'
    });
    expect(result.applied).toBeUndefined();
    const controller = new AbortController();
    const pending = h.ctx.decision.evaluate(a.agent.session, request('cancel'), controller.signal);
    await vi.waitFor(() => expect(h.ctx.decision.records(a.agent.session)).toHaveLength(2), {
      interval: 1
    });
    controller.abort(new Error('user_cancelled'));
    await expect(pending).rejects.toThrow('user_cancelled');
    expect(h.ctx.decision.records(a.agent.session)[1]?.outcome?.status).toBe('cancelled');
  });
});

describe('AgentLoop execution limits', () => {
  it('replans from failed tool receipts without automatically repeating an external effect', async () => {
    const h = await fixture();
    const effects = vi.fn(async () => {
      throw new Error('external result unknown');
    });
    h.ctx.tools.register({
      name: 'effect',
      description: 'external effect',
      sideEffect: 'external-unknown',
      parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'result' }] },
      execute: effects
    });
    const model = new ScriptedAdapter((call) =>
      call === 1 ? tool() : answer('need reconciliation')
    );
    h.ctx.llm.registerAdapter(['fixture'], model);
    const a = await h.create();
    a.agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] })
    );
    await a.agent.whenIdle();
    expect(effects).toHaveBeenCalledTimes(1);
    const records = h.ctx.decision.records(a.agent.session);
    expect(records).toEqual([]);
  });

  it('blocks the default loop after six identical failed steps without declaring completion', async () => {
    const h = await fixture();
    const execute = vi.fn(async () => {
      throw new Error('same missing resource');
    });
    h.ctx.tools.register({
      name: 'effect',
      description: 'read missing resource',
      sideEffect: 'none',
      parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: () => [] },
      execute
    });
    const model = new ScriptedAdapter((call) => (call <= 6 ? tool(`failed-${call}`) : answer()));
    h.ctx.llm.registerAdapter(['fixture'], model);
    const a = await h.create();
    a.agent.followup(
      createUserMessage({
        source: { kind: 'user', inputId: 'repeated-failure-input' },
        content: [{ type: 'text', text: 'fix the issue' }]
      })
    );
    await a.agent.whenIdle();
    expect(execute).toHaveBeenCalledTimes(6);
    expect(model.calls).toBe(6);
    expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'blocked' } }
    });
    expect(
      foldInputProcessing(a.agent.session.workingEvents()).unresolved.has('repeated-failure-input')
    ).toBe(true);
  });

  it.each([false, true])(
    'keeps distinct failures available to the model after successful diagnostics (repaired=%s)',
    async (repaired) => {
      const h = await fixture();
      let writes = 0;
      const execute = vi.fn(async (args: { operation: string }) => {
        if (args.operation === 'inspect') return {};
        writes++;
        if (repaired && writes === 4) return {};
        throw new Error(`write attempt ${writes} failed`);
      });
      h.ctx.tools.register({
        name: 'effect',
        description: 'document operation',
        sideEffect: 'none',
        parameters: {
          type: 'object',
          properties: { operation: { type: 'string' }, attempt: { type: 'number' } }
        },
        output: { schema: { type: 'object' }, render: () => [] },
        execute
      });
      const model = new ScriptedAdapter((call) =>
        call > 13
          ? answer()
          : tool(
              `attempt-${call}`,
              JSON.stringify({
                operation: call % 2 ? 'write' : 'inspect',
                attempt: call
              })
            )
      );
      h.ctx.llm.registerAdapter(['fixture'], model);
      const a = await h.create();
      a.agent.followup(
        createUserMessage({
          source: { kind: 'user', inputId: 'recovery-budget-input' },
          content: [{ type: 'text', text: 'write and verify' }]
        })
      );
      await a.agent.whenIdle();
      expect(writes).toBe(7);
      expect(model.calls).toBe(14);
      expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'completed' } }
      });
      expect(
        foldInputProcessing(a.agent.session.workingEvents()).unresolved.has('recovery-budget-input')
      ).toBe(false);
    }
  );

  it('propagates a failed model response when no retry is authorized', async () => {
    const h = await fixture();
    const model = new ScriptedAdapter(() => [
      {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'unavailable', code: 'RATE_LIMIT' } }
      }
    ]);
    h.ctx.llm.registerAdapter(['fixture'], model);
    const a = await h.create();
    a.agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    );
    await a.agent.whenIdle();
    expect(model.calls).toBe(1);
    expect(h.ctx.decision.records(a.agent.session)).toEqual([]);
    expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } }
    });
  });

  it('propagates thrown credential failures', async () => {
    const h = await fixture();
    const model = new ScriptedAdapter(() => {
      throw new Error('provider_authentication_failed');
    });
    h.ctx.llm.registerAdapter(['fixture'], model);
    const a = await h.create();
    a.agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    );
    await a.agent.whenIdle();
    expect(model.calls).toBe(1);
    expect(h.ctx.decision.records(a.agent.session)).toEqual([]);
    expect(JSON.stringify(a.agent.session.workingEvents())).toContain(
      'provider_authentication_failed'
    );
  });

  it.each([0, 2])(
    'limits a host that asks to retry every failed request to %i retries',
    async (maxRetries) => {
      const h = await fixture();
      h.ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }));
      // A final answer after the limit makes an unbounded implementation fail promptly.
      const model = new ScriptedAdapter((call) =>
        call === maxRetries + 2
          ? answer()
          : [
              {
                type: 'finish',
                reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'provider busy' } }
              }
            ]
      );
      vi.spyOn(model, 'providerRetryPolicy').mockReturnValue(
        resolveRetryPolicy({ mode: 'normal', maxRetries }, 'fixture')
      );
      h.ctx.llm.registerAdapter(['fixture'], model);
      const a = await h.create();
      a.agent.followup(
        createUserMessage({
          source: { kind: 'user', inputId: 'request' },
          content: [{ type: 'text', text: 'hello' }]
        })
      );
      await a.agent.whenIdle();
      expect(model.calls).toBe(maxRetries + 1);
      expect(h.ctx.decision.records(a.agent.session)).toEqual([]);
      expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } }
      });
      expect(foldInputProcessing(a.agent.session.workingEvents()).unresolved.has('request')).toBe(
        true
      );
    }
  );

  it('preserves host-authorized retries and leaves concluding tools in control of their wait protocol', async () => {
    const h = await fixture();
    h.ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }));
    const model = new ScriptedAdapter((call) =>
      call <= 3
        ? [
            {
              type: 'finish',
              reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT' } }
            }
          ]
        : call === 4
          ? tool()
          : answer()
    );
    h.ctx.llm.registerAdapter(['fixture'], model);
    h.ctx.tools.register({
      name: 'effect',
      description: 'concluding tool',
      sideEffect: 'none',
      parameters: { type: 'object' },
      output: { schema: { type: 'null' }, render: () => [] },
      execute: async (_args, exec) => {
        exec.concludeTurn();
        return null;
      }
    });
    const a = await h.create();
    a.agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    );
    await a.agent.whenIdle();
    expect(model.calls).toBe(4);
    expect(h.ctx.decision.records(a.agent.session)).toEqual([]);
    expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } }
    });
  });
});

describe('SQLite decision durability', () => {
  it('resumes with decisions disabled and preserves both applied and unreceipted requests when re-enabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-decision-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'isolated.db');
    let db = await SqliteDatabase.open(path);
    cleanup.push(() => db.close());
    const first = await fixture(db);
    const a = await first.create();
    const session = a.agent.session;
    const id = session.id;
    const signal = new AbortController().signal;
    const record = await first.ctx.decision.evaluate(session, request(), signal);
    await first.ctx.decision.markApplied(session, record.id, 'allow', session.seq - 1);
    const store = new SessionDecisionStore(first.ctx, session);
    const interrupted = request('unreceipted');
    await store.request({
      id: newEntityId(),
      request: interrupted,
      binding: record.binding,
      digest: decisionRequestDigest(interrupted, record.binding),
      requestedAt: new Date().toISOString(),
      providerKind: 'rule'
    });
    await a.dispose();
    await first.host.close();
    await db.close();

    db = await SqliteDatabase.open(path);
    const single = await fixture(db, false);
    expect(single.ctx.get('decision')).toBeUndefined();
    const model = new ScriptedAdapter(() => answer());
    single.ctx.llm.registerAdapter(['fixture'], model);
    const ongoing = await single.ctx.agents.resume({
      resumeSessionId: id,
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
    const live = ongoing.agent.session;
    const before = readSessionDecisions(single.ctx, live);
    expect(before).toHaveLength(2);
    const nextSeq = live.seq;
    ongoing.agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] })
    );
    await ongoing.agent.whenIdle();
    expect(model.calls).toBe(1);
    expect(live.workingEvents().at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } }
    });
    expect(
      live.workingEvents().some((e) => e.seq >= nextSeq && e.type.startsWith('decision/'))
    ).toBe(false);
    expect(readSessionDecisions(single.ctx, live)).toEqual(before);
    await ongoing.dispose();
    await single.host.close();
    await db.close();

    db = await SqliteDatabase.open(path);
    const second = await fixture(db);
    const resumed = await second.ctx.agents.resume({
      resumeSessionId: id,
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
    const replay = await second.ctx.decision.evaluate(resumed.agent.session, request(), signal);
    expect(replay.id).toBe(record.id);
    expect(replay.applied?.choice).toBe('allow');
    expect(
      (await second.ctx.decision.evaluate(resumed.agent.session, interrupted, signal)).outcome
    ).toEqual({ status: 'failed', reason: 'decision_outcome_unknown' });
    const records = second.ctx.decision.records(resumed.agent.session);
    expect(records).toHaveLength(2);
    expect((await db.query('PRAGMA integrity_check')).rows[0]?.['integrity_check']).toBe('ok');
    await resumed.dispose();
  });
});

it.each([
  'CAPABILITY_POLICY_DENIED',
  'CAPABILITY_DISABLED',
  'CAPABILITY_IDENTITY_REQUIRED',
  'CAPABILITY_TASK_REFUSED',
  'CAPABILITY_RESOURCE_SCOPE_DENIED',
  'APPLICATION_CALL_DECLARATION_REQUIRED',
  'AUTHORIZATION_UNAVAILABLE',
  'SESSION_AUTHORIZATION_REVOKED'
])(
  'does not retry authorization refusal %s as execution failure or reset its loop by changing search words',
  async (code) => {
    const h = await fixture();
    const execute = vi.fn(async () => ({}));
    h.ctx.tools.register({
      name: 'effect',
      description: 'Discover tools',
      sideEffect: 'none',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      output: { schema: { type: 'object' }, render: () => [] },
      execute
    });
    h.ctx.on('tools/pre-execute', async () => ({
      kind: 'deny',
      reason: 'Disabled by the owner',
      info: { name: 'CapabilityPolicyError', code }
    }));
    const model = new ScriptedAdapter((call) =>
      call <= 5
        ? tool(`blocked-${call}`, JSON.stringify({ query: `PowerPoint ${call}` }))
        : answer()
    );
    h.ctx.llm.registerAdapter(['fixture'], model);
    const a = await h.create();
    a.agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'create a presentation' }]
      })
    );
    await a.agent.whenIdle();
    expect(execute).not.toHaveBeenCalled();
    expect(model.calls).toBe(3);
    expect(h.ctx.decision.records(a.agent.session)).toEqual([]);
    expect(a.agent.session.workingEvents().at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'blocked' } }
    });
  }
);
