import { evidenceLink } from '@keeco/evaluation';
import { authoringRequirementsSchema, type AuthoringRequirements } from '@keeco/authoring-guidance';
import { newEntityId } from '@keeco/ids';
import { OptimizationRegistry } from './registry.js';
import {
  budgetSchema,
  OptimizationError,
  OptimizationCallError,
  optimizationDigest as digest,
  type OptimizationActor,
  type OptimizationBudget,
  type OptimizationCandidate,
  type OptimizationEvidence,
  type OptimizationJob,
  type OptimizationKind,
  type OptimizationPorts,
  type OptimizationStore,
  type OptimizationTrial
} from './types.js';

const publicEvidence = (e: OptimizationEvidence) => {
  const { benchmark: _native, ...rest } = e;
  return rest;
};
/** Private snapshots and hidden cases never cross the model/UI projection. */
export function optimizationBenchmarkReceipts(job: OptimizationJob) {
  if (job.benchmarkReceipts) return job.benchmarkReceipts;
  return [
    { label: '开发评价 · 无 Skill 对照', evidence: job.noSkillEvidence?.benchmark },
    { label: '开发评价 · 原版本', evidence: job.baselineEvidence?.benchmark },
    ...job.candidates.map((c, i) => ({
      label: `开发评价 · 候选版本 ${i + 1}`,
      evidence: c.development?.benchmark
    })),
    { label: '最终验证 · 原版本', evidence: job.final?.baseline.benchmark },
    { label: '最终验证 · 候选版本', evidence: job.final?.candidate.benchmark }
  ].flatMap((r) => (r.evidence ? [{ label: r.label, evidence: r.evidence }] : []));
}
export function optimizationView(job: OptimizationJob) {
  const {
    suite,
    baseline,
    activeStep: _step,
    benchmarkReceipts: _receipts,
    modelOrigin: _modelOrigin,
    ...safe
  } = job;
  return {
    ...safe,
    ...(job.baselineEvidence ? { baselineEvidence: publicEvidence(job.baselineEvidence) } : {}),
    ...(job.noSkillEvidence ? { noSkillEvidence: publicEvidence(job.noSkillEvidence) } : {}),
    candidates: job.candidates.map((c) => ({
      ...c,
      ...(c.development ? { development: publicEvidence(c.development) } : {})
    })),
    ...(job.final
      ? {
          final: {
            ...job.final,
            baseline: publicEvidence(job.final.baseline),
            candidate: publicEvidence(job.final.candidate)
          }
        }
      : {}),
    ...(suite?.benchmark
      ? {
          benchmarkEvidence: optimizationBenchmarkReceipts(job).map((r) =>
            evidenceLink(
              r.evidence,
              r.label,
              `/api/v1/sessions/${job.sessionId}/optimizations/${job.id}`
            )
          )
        }
      : {}),
    pin: {
      plugin: job.pin.plugin,
      version: job.pin.version,
      digest: job.pin.digest,
      configDigest: job.pin.configDigest
    },
    ...(baseline
      ? {
          baseline: {
            entityId: baseline.entityId,
            revisionId: baseline.revisionId,
            digest: baseline.digest,
            name: baseline.name,
            instruction: baseline.instruction
          }
        }
      : {}),
    ...(suite
      ? {
          suite: {
            id: suite.id,
            digest: suite.digest,
            developmentCount:
              suite.benchmark?.tasks.filter((t) => t.purpose === 'development').length ??
              suite.development.length,
            holdoutCount:
              suite.benchmark?.tasks.filter((t) => t.purpose === 'final').length ??
              suite.holdout.length,
            ...(suite.benchmark
              ? {
                  benchmark: {
                    name: suite.benchmark.name,
                    budget: suite.benchmark.budget,
                    limitations: suite.benchmark.limitations
                  }
                }
              : {}),
            repeats: suite.repeats
          }
        }
      : {})
  };
}
export function optimizationModelView(job: OptimizationJob) {
  const view = optimizationView(job);
  // Final hidden outcomes are human-only. They cannot steer another proposal.
  const {
    final: _final,
    executions: _executions,
    benchmarkProgress: _progress,
    benchmarkEvidence: _evidence,
    ...safe
  } = view;
  return safe;
}
const message = (error: unknown) => {
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[a-z][a-z0-9_]{0,100}$/.test(error.code)
  )
    return error.code;
  return 'optimization_operation_failed';
};
export class OptimizationService {
  private readonly active = new Map<string, AbortController>();
  constructor(
    readonly store: OptimizationStore,
    readonly registry: OptimizationRegistry,
    private readonly ports: OptimizationPorts
  ) {}
  async accept(
    actor: OptimizationActor,
    kind: OptimizationKind,
    origin: OptimizationJob['origin'],
    pin?: OptimizationJob['pin']
  ) {
    await this.ports.authorize(actor);
    const strategy = pin ? await this.registry.ensure(kind, pin) : this.registry.resolve(kind);
    const job = await this.store.create({
      ...actor,
      id: newEntityId(),
      kind,
      version: 0,
      state: 'collecting',
      pin: strategy.pin,
      origin,
      budget: budgetSchema.parse({}),
      candidates: [],
      usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
      cancelRequested: false,
      createdAt: new Date().toISOString()
    });
    if (
      job.kind !== kind ||
      digest(job.origin) !== digest(origin) ||
      digest(job.pin) !== digest(strategy.pin)
    )
      throw new OptimizationError('optimization_request_conflict');
    return job;
  }
  async get(actor: OptimizationActor, id: string) {
    await this.ports.authorize(actor);
    await this.store.recoverInterrupted(actor, id);
    const job = await this.store.get(actor, id);
    if (!job) throw new OptimizationError('optimization_not_found');
    if (
      job.state !== 'running' &&
      job.activeStep?.kind === 'model' &&
      job.activeStep.outcomeUnknown &&
      this.ports.recoverUsage
    ) {
      const step = job.activeStep;
      const tokens = await this.ports.recoverUsage(actor, step.id);
      if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0)
        return this.store.locked(actor, id, async (current, save) => {
          if (current.activeStep?.id === step.id && current.activeStep.outcomeUnknown) {
            current.usage.tokens += tokens;
            current.usage.reservedTokens -= step.tokenReservation ?? 0;
            current.usage.unknownCalls--;
            delete current.activeStep;
            await save();
          }
          return current;
        });
    }
    return job;
  }
  async list(actor: OptimizationActor) {
    await this.ports.authorize(actor);
    for (const job of await this.store.list(actor)) await this.get(actor, job.id);
    return this.store.list(actor);
  }
  async recordRequirements(
    actor: OptimizationActor,
    id: string,
    version: number,
    input: AuthoringRequirements
  ) {
    await this.ports.authorize(actor);
    const requirements = authoringRequirementsSchema.parse(input);
    return this.store.locked(actor, id, async (job, save) => {
      if (
        job.version !== version ||
        !['collecting', 'ready'].includes(job.state) ||
        job.cancelRequested
      )
        throw new OptimizationError('optimization_version_conflict');
      if (digest(job.requirements ?? null) === digest(requirements)) return job;
      job.requirements = requirements;
      // Re-select an appropriate suite and budget after a requirements change.
      job.state = 'collecting';
      await save();
      return job;
    });
  }
  async configure(
    actor: OptimizationActor,
    id: string,
    version: number,
    input: { targetId: string; suiteId: string; budget: OptimizationBudget }
  ) {
    await this.ports.authorize(actor);
    return this.store.locked(actor, id, async (job, save) => {
      await this.registry.ensure(job.kind, job.pin);
      if (
        job.version !== version ||
        !['collecting', 'ready'].includes(job.state) ||
        job.cancelRequested
      )
        throw new OptimizationError('optimization_version_conflict');
      const budget = budgetSchema.parse(input.budget);
      const baseline = await this.ports.capture(actor, job.kind, input.targetId);
      const suite = await this.ports.suite(actor, job.kind, input.targetId, input.suiteId);
      if (!suite.benchmark && (suite.development.length < 1 || suite.holdout.length < 1))
        throw new OptimizationError('optimization_suite_incomplete');
      if (
        new Set([...suite.development, ...suite.holdout].map((c) => c.id)).size !==
        suite.development.length + suite.holdout.length
      )
        throw new OptimizationError('optimization_suite_duplicate');
      job.baseline = baseline;
      job.suite = suite;
      job.budget = budget;
      job.state = 'ready';
      await save();
      return job;
    });
  }
  async cancel(actor: OptimizationActor, id: string) {
    await this.ports.authorize(actor);
    await this.store.cancel(actor, id);
    this.active.get(id)?.abort();
    const current = await this.get(actor, id);
    if (!['running', 'adopting', 'adopted'].includes(current.state))
      await this.store.locked(actor, id, async (job, save) => {
        job.state = 'cancelled';
        await save();
      });
    return this.get(actor, id);
  }
  async run(actor: OptimizationActor, id: string, version: number, signal?: AbortSignal) {
    await this.ports.authorize(actor);
    return this.store.locked(actor, id, async (job, save) => {
      if (actor.modelOrigin) job.modelOrigin = structuredClone(actor.modelOrigin);
      actor = {
        tenantId: job.tenantId,
        userId: job.userId,
        sessionId: job.sessionId,
        ...(job.modelOrigin ? { modelOrigin: structuredClone(job.modelOrigin) } : {})
      };
      const strategy = await this.registry.ensure(job.kind, job.pin);
      if (job.version !== version) throw new OptimizationError('optimization_version_conflict');
      if (job.state === 'running') {
        job.state = 'failed';
        job.failure = 'optimization_interrupted_no_replay';
        await save();
        return job;
      }
      if (job.state !== 'ready' || !job.baseline || !job.suite || job.cancelRequested)
        throw new OptimizationError('optimization_not_ready');
      await this.ports.validate(actor, job.baseline, job.kind);
      const baseline = job.baseline,
        suite = job.suite;
      const controller = new AbortController();
      this.active.set(id, controller);
      const combined = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(job.budget.maxWallTimeMs),
        ...(signal ? [signal] : [])
      ]);
      const poll = setInterval(() => {
        void this.store
          .get(actor, id)
          .then((current) => {
            if (current?.cancelRequested) controller.abort();
          })
          .catch(() => controller.abort());
      }, 500);
      job.state = 'running';
      job.startedAt = new Date().toISOString();
      await save();
      const alive = async () => {
        combined.throwIfAborted();
        job.cancelRequested ||= (await this.store.get(actor, id))?.cancelRequested ?? false;
        if (job.cancelRequested) throw new OptimizationError('optimization_cancelled');
        await this.registry.ensure(job.kind, job.pin);
        await this.ports.authorize(actor);
        await this.ports.validate(actor, baseline, job.kind);
      };
      const call = async (
        instructions: string[],
        prompt: string,
        responseFormat?: 'json_object',
        callSignal: AbortSignal = combined,
        turn?: import('./types.js').OptimizationModelTurn
      ) => {
        await alive();
        // The trusted host reserves the pinned joint input/completion context capacity.
        // This is an allowance, never a character-based estimate of actual usage.
        const reserve = await this.ports.tokenReservation(baseline);
        if (!Number.isSafeInteger(reserve) || reserve <= 0)
          throw new OptimizationError('optimization_model_capacity_required');
        if (
          job.usage.calls >= job.budget.maxModelCalls ||
          (job.budget.maxTokens !== null &&
            job.usage.tokens + job.usage.reservedTokens + reserve > job.budget.maxTokens)
        )
          throw new OptimizationError('optimization_budget_exhausted');
        const operationId = newEntityId();
        job.activeStep = { id: operationId, kind: 'model', tokenReservation: reserve };
        job.usage.calls++;
        job.usage.reservedTokens += reserve;
        await save();
        try {
          await alive();
          const result = await this.ports.generate({
            actor,
            baseline,
            instructions,
            prompt,
            signal: callSignal,
            auditId: operationId,
            ...(turn ? { turn } : {}),
            ...(responseFormat ? { responseFormat } : {})
          });
          if (
            !Number.isSafeInteger(result.totalTokens) ||
            result.totalTokens < 0 ||
            !result.modelFingerprint
          )
            throw new OptimizationError('optimization_usage_missing');
          job.usage.tokens += result.totalTokens;
          job.usage.reservedTokens -= reserve;
          delete job.activeStep;
          await save();
          if (result.totalTokens > reserve)
            throw new OptimizationError('optimization_usage_bound_exceeded');
          return result;
        } catch (error) {
          if (
            job.activeStep &&
            error instanceof OptimizationCallError &&
            Number.isSafeInteger(error.totalTokens) &&
            error.totalTokens >= 0
          ) {
            job.usage.tokens += error.totalTokens;
            job.usage.reservedTokens -= reserve;
            delete job.activeStep;
            await save();
          }
          if (job.activeStep) {
            if (!job.activeStep.outcomeUnknown) job.usage.unknownCalls++;
            job.activeStep.outcomeUnknown = true;
            await save();
          }
          throw error;
        }
      };
      const evaluate = async (
        instruction: string,
        candidateDigest: string,
        partition: 'development' | 'holdout'
      ): Promise<OptimizationEvidence> => {
        if (suite.benchmark) {
          if (job.kind !== 'skill' || !this.ports.evaluation)
            throw new OptimizationError('optimization_benchmark_unavailable');
          const plan = suite.benchmark;
          const role = !instruction
            ? 'no-skill'
            : candidateDigest === digest(baseline.instruction)
              ? 'baseline'
              : 'candidate';
          const native = await this.ports.evaluation.evaluate({
            role,
            onProgress: async (progress) => {
              job.benchmarkProgress = progress;
              await save();
            },
            actor,
            parentId: job.id,
            lineageId: baseline.entityId,
            plan,
            candidate: {
              ...(instruction ? {} : { mode: 'no-skill' as const }),
              digest: candidateDigest,
              instruction,
              snapshotDigest: digest({ snapshot: baseline.snapshot, instruction })
            },
            purpose: partition === 'holdout' ? 'final' : 'development',
            signal: combined,
            ...(partition === 'holdout'
              ? {
                  finalCandidates: [
                    digest(baseline.instruction),
                    job.candidates.find((c) => c.id === job.bestId)!.digest
                  ]
                }
              : {}),
            authorize: alive,
            call: (instructions, prompt, signal) => call(instructions, prompt, undefined, signal)
          });
          this.ports.evaluation.verifyEvidence(
            plan,
            {
              digest: candidateDigest,
              instruction,
              snapshotDigest: digest({ snapshot: baseline.snapshot, instruction })
            },
            native
          );
          const label = `${partition === 'holdout' ? '最终验证' : '开发评价'} · ${role === 'no-skill' ? '无 Skill 对照' : role === 'baseline' ? '原版本' : '候选版本'}`;
          (job.benchmarkReceipts ??= []).push({ label, evidence: native });
          await save();
          return {
            id: newEntityId(),
            candidateDigest,
            suiteDigest: suite.digest,
            environmentDigest: native.environmentDigest,
            partition,
            trials: native.trials.map((t) => ({
              id: t.id,
              caseId: t.taskKey,
              repeat: t.repeat,
              passed: t.passed,
              failedChecks: [],
              outputDigest: t.artifacts[0]!.digest,
              totalTokens: t.totalTokens,
              latencyMs: t.latencyMs,
              modelFingerprint: t.modelFingerprint
            })),
            score: native.score,
            criticalFailures: native.passed ? 0 : native.trials.filter((t) => !t.passed).length,
            benchmark: native
          };
        }
        const cases = suite[partition];
        const trials: OptimizationTrial[] = [];
        for (const item of cases)
          for (let repeat = 0; repeat < suite.repeats; repeat++) {
            await alive();
            const started = performance.now();
            const result = await this.ports.execute({
              actor,
              kind: job.kind,
              baseline,
              instruction,
              prompt: item.prompt,
              signal: combined,
              call: (instructions, prompt, turn) =>
                call(instructions, prompt, undefined, combined, turn)
            });
            const failedChecks = item.checks.flatMap((check, index) =>
              this.ports.check(result.content, check) ? [] : [index]
            );
            const trial = {
              id: newEntityId(),
              caseId: item.id,
              repeat,
              passed: failedChecks.length === 0,
              failedChecks,
              outputDigest: digest(result.content),
              ...(result.toolEvidence ? { toolEvidence: result.toolEvidence } : {}),
              totalTokens: result.totalTokens,
              latencyMs: Math.round(performance.now() - started),
              modelFingerprint: result.modelFingerprint
            };
            trials.push(trial);
            (job.executions ??= []).push({ partition, candidateDigest, trial });
            await save();
          }
        const fingerprints = new Set(trials.map((t) => t.modelFingerprint));
        if (fingerprints.size !== 1) throw new OptimizationError('optimization_model_drift');
        const weighted = trials.reduce(
          (sum, t) => sum + (t.passed ? cases.find((c) => c.id === t.caseId)!.weight : 0),
          0
        );
        return {
          id: newEntityId(),
          candidateDigest,
          suiteDigest: suite.digest,
          environmentDigest: digest({
            baseline: baseline.digest,
            model: [...fingerprints],
            scorer: 'ako-check/v1'
          }),
          partition,
          trials,
          score: weighted / (cases.reduce((sum, c) => sum + c.weight, 0) * suite.repeats),
          criticalFailures: trials.filter(
            (t) => !t.passed && cases.find((c) => c.id === t.caseId)!.critical
          ).length
        };
      };
      try {
        if (suite.benchmark) {
          job.noSkillEvidence = await evaluate('', digest({ mode: 'no-skill' }), 'development');
          await save();
        }
        job.baselineEvidence = await evaluate(
          baseline.instruction,
          digest(baseline.instruction),
          'development'
        );
        await save();
        let best: OptimizationCandidate | undefined;
        // Quality is the only objective in this lane; a saturated development
        // baseline leaves no measurable gain. Do not spend on pointless proposals
        // or consume the hidden set merely to show a successful workflow.
        if (job.baselineEvidence.score === 1 && job.baselineEvidence.criticalFailures === 0) {
          job.state = 'no_improvement';
          return job;
        }
        for (let iteration = 0; iteration < job.budget.maxIterations; iteration++) {
          const observation = {
            instruction: best?.instruction ?? baseline.instruction,
            development: suite.development,
            failures: (best?.development ?? job.baselineEvidence).trials
              .filter((t) => !t.passed)
              .map((t) => t.caseId),
            ...((best?.development ?? job.baselineEvidence).benchmark
              ? {
                  benchmarkFeedback: this.ports.evaluation!.developmentFeedback(
                    (best?.development ?? job.baselineEvidence).benchmark!
                  )
                }
              : {}),
            iteration
          };
          if (suite.benchmark) {
            const now = new Date().toISOString();
            job.benchmarkProgress = {
              phase: 'proposing',
              purpose: 'development',
              role: 'candidate',
              completed: 0,
              total: 0,
              startedAt: now,
              updatedAt: now
            };
            await save();
          }
          const proposal = await strategy.propose(
            observation,
            async (system, data) => (await call([system], data, 'json_object')).content
          );
          if (
            !proposal.instruction.trim() ||
            Buffer.byteLength(proposal.instruction) > 60000 ||
            !proposal.hypothesis.trim()
          )
            throw new OptimizationError('optimization_proposal_invalid');
          const candidate: OptimizationCandidate = {
            id: newEntityId(),
            parentId: best?.id ?? null,
            instruction: proposal.instruction,
            digest: digest(proposal.instruction),
            hypothesis: proposal.hypothesis
          };
          job.candidates.push(candidate);
          await save();
          if (
            candidate.digest === digest(baseline.instruction) ||
            job.candidates.slice(0, -1).some((c) => c.digest === candidate.digest)
          ) {
            candidate.failure = 'optimization_duplicate_candidate';
            await save();
            continue;
          }
          candidate.development = await evaluate(
            candidate.instruction,
            candidate.digest,
            'development'
          );
          if (candidate.development.environmentDigest !== job.baselineEvidence.environmentDigest)
            throw new OptimizationError('optimization_model_drift');
          if (
            candidate.development.criticalFailures === 0 &&
            candidate.development.score > (best?.development?.score ?? job.baselineEvidence.score)
          ) {
            best = candidate;
            job.bestId = candidate.id;
          }
          await save();
        }
        if (!best) {
          job.state = 'no_improvement';
          return job;
        }
        // Exactly one holdout gate, after candidate selection has finished. No
        // final cases, outputs or failures are ever fed into the proposer.
        if (!suite.benchmark) await this.store.claimHoldout(job);
        const finalBaseline = await evaluate(
          baseline.instruction,
          digest(baseline.instruction),
          'holdout'
        );
        const finalCandidate = await evaluate(best.instruction, best.digest, 'holdout');
        const trainGain = best.development!.score - job.baselineEvidence.score;
        // Candidate selection is adaptive on development cases. Only the fresh
        // holdout can support this one-sided 95% bound for paired case gains.
        // Repeats are averaged within a case, never treated as independent samples.
        const weights = suite.benchmark
          ? suite.benchmark.tasks.filter((t) => t.purpose === 'final').map(() => 1)
          : suite.holdout.map((c) => c.weight);
        const gainLowerBound =
          finalCandidate.score -
          finalBaseline.score -
          Math.sqrt(2 * Math.log(20) * weights.reduce((sum, w) => sum + w * w, 0)) /
            weights.reduce((sum, w) => sum + w, 0);
        const reasons = [
          ...(gainLowerBound <= 0 ? ['gain_uncertain'] : []),
          ...(trainGain + 1e-12 < suite.minGain ? ['insufficient_development_gain'] : []),
          ...(finalCandidate.score + 1e-12 < finalBaseline.score ? ['holdout_regression'] : []),
          ...(finalCandidate.criticalFailures ? ['critical_failure'] : []),
          ...(finalCandidate.environmentDigest !== job.baselineEvidence.environmentDigest ||
          finalBaseline.environmentDigest !== job.baselineEvidence.environmentDigest
            ? ['model_drift']
            : []),
          ...((suite.benchmark
            ? suite.benchmark.tasks.filter((t) => t.purpose === 'development').length
            : suite.development.length) < 8 || weights.length < 8
            ? ['insufficient_independent_cases']
            : [])
        ];
        job.final = {
          baseline: finalBaseline,
          candidate: finalCandidate,
          eligible: reasons.length === 0,
          reasons,
          gainLowerBound
        };
        if (reasons.length) {
          job.state = 'no_improvement';
          return job;
        }
        job.review = {
          id: newEntityId(),
          digest: digest({
            candidate: best,
            baseline: baseline.digest,
            suite: suite.digest,
            final: job.final,
            pin: job.pin
          }),
          expiresAt: new Date(Date.now() + 86400000).toISOString()
        };
        job.state = 'reviewing';
        return job;
      } catch (error) {
        const current = await this.store.get(actor, id);
        job.cancelRequested ||= current?.cancelRequested ?? false;
        job.failure = message(error);
        job.state = job.cancelRequested
          ? 'cancelled'
          : message(error) === 'optimization_budget_exhausted' ||
              (combined.aborted && !signal?.aborted)
            ? 'budget_exhausted'
            : 'failed';
        return job;
      } finally {
        clearInterval(poll);
        this.active.delete(id);
        job.finishedAt = new Date().toISOString();
        if (
          job.benchmarkProgress &&
          !['completed', 'failed', 'cancelled'].includes(job.benchmarkProgress.phase)
        ) {
          job.benchmarkProgress = {
            ...job.benchmarkProgress,
            stoppedAtPhase: job.benchmarkProgress.phase,
            phase: job.state === 'cancelled' ? 'cancelled' : job.failure ? 'failed' : 'completed',
            ...(job.failure ? { errorCode: job.failure } : {}),
            finishedAt: job.finishedAt,
            updatedAt: job.finishedAt
          };
        }
        await save();
        if (job.cancelRequested && job.state !== 'cancelled') {
          job.state = 'cancelled';
          delete job.review;
          await save();
        }
      }
    });
  }
  async decide(
    actor: OptimizationActor,
    id: string,
    input: {
      reviewId: string;
      digest: string;
      decision: 'adopt' | 'keep';
      source: 'button' | 'human_input';
      text?: string;
    }
  ) {
    await this.ports.authorize(actor);
    return this.store.locked(actor, id, async (job, save) => {
      const best = job.candidates.find((c) => c.id === job.bestId);
      if (
        !job.review ||
        job.review.id !== input.reviewId ||
        job.review.digest !== input.digest ||
        !best ||
        !job.baseline
      )
        throw new OptimizationError('optimization_review_changed');
      if (job.receipt) return job;
      await this.registry.ensure(job.kind, job.pin);
      if (job.activeStep?.kind === 'adopt') {
        const receipt = await this.ports.recover(
          actor,
          job.kind,
          job.baseline,
          best,
          job.activeStep.id
        );
        if (receipt) {
          job.receipt = receipt;
          job.state = 'adopted';
          delete job.activeStep;
          await save();
          return job;
        }
        throw new OptimizationError('optimization_adoption_outcome_unknown');
      }
      if (
        job.state !== 'reviewing' ||
        job.cancelRequested ||
        Date.parse(job.review.expiresAt) < Date.now()
      )
        throw new OptimizationError('optimization_review_expired');
      if (input.decision === 'keep') {
        job.state = 'cancelled';
        await save();
        return job;
      }
      if (
        !job.final?.eligible ||
        job.review.digest !==
          digest({
            candidate: best,
            baseline: job.baseline.digest,
            suite: job.suite!.digest,
            final: job.final,
            pin: job.pin
          })
      )
        throw new OptimizationError('optimization_review_changed');
      await this.ports.validate(actor, job.baseline, job.kind);
      job.review.decision = {
        userId: actor.userId,
        source: input.source,
        ...(input.text ? { text: input.text } : {}),
        at: new Date().toISOString()
      };
      job.state = 'adopting';
      job.activeStep = { id: newEntityId(), kind: 'adopt' };
      await save();
      if (job.cancelRequested) {
        job.state = 'cancelled';
        delete job.activeStep;
        await save();
        return job;
      }
      try {
        job.receipt = await this.ports.adopt(
          actor,
          job.kind,
          job.baseline,
          best,
          job.activeStep.id
        );
        job.state = 'adopted';
        delete job.activeStep;
        delete job.failure;
      } catch (error) {
        job.failure = message(error);
      }
      await save();
      return job;
    });
  }
}
