import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { evaluationDigest as digest } from '@keeco/evaluation';
import { evaluationFixture } from './evaluation-fixture.js';

it('stops a recovered benchmark from returning after its owner disables it', async () => {
  const fixture = await evaluationFixture();
  const earlier = { ...fixture.contribution, pin: { ...fixture.contribution.pin, version: '0' } };
  const recovery = Promise.withResolvers<typeof earlier>();
  fixture.registry.setRecovery(() => recovery.promise);
  const lookup = fixture.registry.ensure(earlier.key, earlier.pin);
  fixture.disable();
  recovery.resolve(earlier);
  await expect(lookup).rejects.toThrow('benchmark_disabled');
});
it('pins contributions, prevents conflicting owners, and old disposal cannot disable the new version', async () => {
  const f = await evaluationFixture();
  expect(() =>
    f.registry.register({ ...f.contribution, pin: { ...f.contribution.pin, plugin: 'other' } })
  ).toThrow('owner_conflict');
  const next = { ...f.contribution, pin: { ...f.contribution.pin, digest: digest('new') } };
  const disableNext = f.registry.register(next);
  f.disable();
  expect(await f.registry.ensure(f.contribution.key, f.contribution.pin)).toBe(f.contribution);
  disableNext();
  await expect(f.registry.ensure(f.contribution.key, f.contribution.pin)).rejects.toThrow(
    'disabled'
  );
});
it('reuses completed native evidence and never replays an unknown trial', async () => {
  const f = await evaluationFixture();
  const evidence = await f.service.evaluate(f.request);
  f.service.verifyEvidence(f.plan, f.request.candidate, evidence);
  expect((await f.service.evaluate(f.request)).trials).toEqual(evidence.trials);
  expect(f.seen).toHaveLength(1);
  const row = [...f.store.trials.values()][0]!;
  row.status = 'running';
  delete row.evidence;
  await expect(f.service.evaluate(f.request)).rejects.toThrow('interrupted_no_replay');
  expect(f.seen).toHaveLength(1);
});
it('final evidence cannot become feedback or be reused by another session or candidate', async () => {
  const f = await evaluationFixture();
  const request = {
    ...f.request,
    purpose: 'final' as const,
    finalCandidates: [f.request.candidate.digest]
  };
  const result = await f.service.evaluate(request);
  expect(() => f.service.developmentFeedback(result)).toThrow('final_feedback_forbidden');
  await expect(
    f.service.evaluate({
      ...request,
      actor: { ...request.actor, sessionId: newEntityId() },
      parentId: newEntityId(),
      lineageId: newEntityId()
    })
  ).rejects.toThrow('final_already_exposed');
  expect(() =>
    f.service.verifyEvidence(f.plan, { ...request.candidate, digest: 'changed' }, result)
  ).toThrow('evidence_mismatch');
});
it('records model reservations before calls and denies plan mutation and cancellation', async () => {
  const f = await evaluationFixture({ maxCalls: 1 });
  await f.service.evaluate(f.request);
  await expect(
    f.service.evaluate({ ...f.request, candidate: { ...f.request.candidate, digest: 'another' } })
  ).rejects.toThrow('model_budget_exhausted');
  await expect(
    f.service.evaluate({ ...f.request, plan: { ...f.plan, minimumScore: 0 } })
  ).rejects.toThrow('plan_changed');
  await expect(f.service.evaluate({ ...f.request, signal: AbortSignal.abort() })).rejects.toThrow();
});

it('registers SkillsBench as an independent Cordis contribution and disposes it', async () => {
  const { Context } = await import('@keeco/cordis');
  const {
    BenchmarkRegistry,
    EvaluationService,
    MemoryEvaluationStore,
    createBenchmarkRegistryPlugin,
    createEvaluationPlugin
  } = await import('@keeco/evaluation');
  const { createSkillsBenchPlugin } = await import('@keeco/bench-skillsbench');
  const f = await evaluationFixture();
  const ctx = new Context(),
    registry = new BenchmarkRegistry();
  const host = ctx.plugin(createBenchmarkRegistryPlugin(registry));
  const evaluation = ctx.plugin(
    createEvaluationPlugin(new EvaluationService(registry, new MemoryEvaluationStore()))
  );
  const bench = ctx.plugin(createSkillsBenchPlugin(f.contribution));
  await host;
  await evaluation;
  await bench;
  expect((await ctx.evaluation.service.catalog())[0]?.benchmark).toBe(f.contribution.key);
  await bench.dispose();
  expect(registry.list()).toHaveLength(0);
  await ctx.fiber.dispose();
});
it('tasks exposed during development cannot later be relabeled as fresh final tasks', async () => {
  const f = await evaluationFixture();
  await f.service.evaluate(f.request);
  await expect(
    f.store.claimFinal(f.actor, newEntityId(), [f.plan.tasks[0]!.digest], newEntityId(), [
      'candidate'
    ])
  ).rejects.toThrow('final_already_exposed');
});
it('plugin disable aborts an in-flight model call through the shared cancellation signal', async () => {
  const f = await evaluationFixture();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const running = f.service.evaluate({
    ...f.request,
    call: async (_i, _p, signal) => {
      entered();
      await new Promise<void>((_resolve, reject) =>
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      );
      throw Error('unreachable');
    }
  });
  const assertion = expect(running).rejects.toThrow('benchmark_disabled');
  await started;
  f.disable();
  await assertion;
  expect([...f.store.trials.values()][0]?.status).toBe('failed');
});
