import { Context } from '@keeco/cordis';
import { HarnessHost, ModuleResolver } from '@keeco/harness';
import { SessionId } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import { newEntityId } from '@keeco/ids';
import { createDecisionSupervisor, MonitorService } from '@keeco/monitor';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runtimeDecisionPlugin } from '../packages/execution-plane/src/harness/strategy-decisions.js';

const answer = () => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Response.json({
    options: ['C1', 'C2', 'uncertain'],
    probabilities: [0.96, 0.03, 0.01],
    choice: 'C1',
    choice_index: 0
  }).body!
});

async function fixture() {
  let now = 0;
  const monitor = new MonitorService(new Context(), { capacity: 32 });
  const decisionSupervisor = createDecisionSupervisor(
    (event) => monitor.record(event),
    () => now
  );
  const host = new HarnessHost();
  onTestFinished(async () => {
    await host.close();
  });
  const principal = {
    tenantId: newEntityId(),
    workspaceId: newEntityId(),
    subject: { kind: 'user', id: newEntityId() },
    source: 'http-session',
    delegatedBy: null
  } as const;
  const model = newEntityId();
  const strategyModels = { context: model, capabilities: model, workflow: model };
  const call = vi.fn(async () => answer());
  const failure = () => call.mockRejectedValueOnce(new Error('private-provider-detail'));
  const open = async () => {
    const generation = await host.prepare({
      publicationId: newEntityId(),
      entries: [],
      moduleResolver: new ModuleResolver({ mode: 'release' }),
      decisionSupervisor,
      decisionPlugins: [runtimeDecisionPlugin({ call, resolve: async () => ({ strategyModels }) })]
    });
    const ctx = generation.internalContext();
    const { agent } = await ctx.agents.create({
      sessionId: SessionId(newEntityId()),
      agentOptions: { provider: 'fixture', model: 'fixture' }
    });
    const ask = (purpose: keyof typeof strategyModels = 'context') => {
      const choice = {
        principal,
        purpose,
        text: 'private-user-request',
        candidates: ['private-a', 'private-b'],
        signal: new AbortController().signal
      };
      if (purpose === 'workflow')
        return ctx.strategyDecisions.select(choice, {
          runId: newEntityId(),
          callId: newEntityId()
        });
      const { seq } = agent.session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: choice.text }]
        }),
        { surfaceOp: 'append' }
      );
      return ctx.strategyDecisions.select(choice, { agent, seq, turn: 1 });
    };
    return { ask, records: () => ctx.decision.records(agent.session) };
  };
  return {
    open,
    model,
    strategyModels,
    failure,
    call,
    monitor,
    advance(ms: number) {
      now += ms;
    }
  };
}

it('shares a cooldown across generations only for the failing decision and model, then admits a single probe', async () => {
  const { open, model, strategyModels, failure, call, monitor, advance } = await fixture();
  const first = await open();
  const second = await open();
  for (const run of [first, second, first]) {
    failure();
    expect(await run.ask()).toBeUndefined();
  }
  expect(call).toHaveBeenCalledTimes(3);
  expect(await second.ask()).toBeUndefined();
  expect(second.records().at(-1)?.outcome).toEqual({
    status: 'failed',
    reason: 'decision_monitor_cooldown'
  });
  advance(29_999);
  expect(await first.ask()).toBeUndefined();
  expect(call).toHaveBeenCalledTimes(3);
  expect(await first.ask('capabilities')).toBe(0);
  strategyModels.context = newEntityId();
  expect(await second.ask()).toBe(0);
  strategyModels.context = model;
  expect(await second.ask()).toBeUndefined();
  expect(call).toHaveBeenCalledTimes(5);

  advance(1);
  const gate = Promise.withResolvers<void>();
  call.mockImplementationOnce(async () => {
    await gate.promise;
    return answer();
  });
  const probe = first.ask();
  try {
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(6));
    expect(await second.ask()).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(6);
  } finally {
    gate.resolve();
  }
  expect(await probe).toBe(0);
  expect(await second.ask()).toBe(0);
  expect(call).toHaveBeenCalledTimes(7);
  const events = monitor.snapshot().events;
  expect(events.map((e) => e.name)).toEqual([
    'decision.failed',
    'decision.failed',
    'decision.cooldown',
    'decision.skipped',
    'decision.skipped',
    'decision.answered',
    'decision.answered',
    'decision.skipped',
    'decision.skipped',
    'decision.answered',
    'decision.answered'
  ]);
  expect(JSON.stringify(events)).not.toContain(model);
  expect(JSON.stringify([events, first.records(), second.records()])).not.toContain('private-');
});

it('counts consecutive workflow failures and reopens the cooldown when a probe fails', async () => {
  const { open, failure, call, advance } = await fixture();
  const { ask } = await open();
  const fail = async () => {
    failure();
    expect(await ask('workflow')).toEqual({ provider: 'jev', fallback: 'unavailable' });
  };
  await fail();
  await fail();
  expect(await ask('workflow')).toEqual({ provider: 'jev', selected: 'private-a' });
  await fail();
  await fail();
  await fail();
  expect(await ask('workflow')).toEqual({ provider: 'jev', fallback: 'cooldown' });
  expect(call).toHaveBeenCalledTimes(6);
  advance(30_000);
  await fail();
  advance(29_999);
  expect(await ask('workflow')).toEqual({ provider: 'jev', fallback: 'cooldown' });
  expect(call).toHaveBeenCalledTimes(7);
  advance(1);
  expect(await ask('workflow')).toEqual({ provider: 'jev', selected: 'private-a' });
});
