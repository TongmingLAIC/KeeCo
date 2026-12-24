import {
  CreatorError,
  type CreatorActor,
  type CreatorOptimizationPort
} from '@keeco/creator-runtime';
import type { OptimizationRegistry } from '@keeco/optimization-runtime';
import type { EvaluationPort } from '@keeco/evaluation';

export interface CreatorOptimizationHost {
  optimizers: OptimizationRegistry;
  evaluation?: Pick<EvaluationPort, 'developmentFeedback'> | undefined;
  authorize(actor: CreatorActor): Promise<void>;
  callModel(input: {
    actor: CreatorActor;
    model: { identifier: string; revisionDigest: string };
    instructions: readonly string[];
    transcript: { role: 'user' | 'assistant' | 'system'; content: string }[];
    auditRequestId: string;
    signal: AbortSignal;
    automaticRepair: boolean;
    responseFormat: 'json_object';
    authorizeRepair(): Promise<void>;
  }): Promise<string>;
}

export function createCreatorOptimization(
  options: CreatorOptimizationHost
): CreatorOptimizationPort {
  return {
    pins: () =>
      Object.fromEntries(
        options.optimizers.list().map((entry) => [entry.kind, structuredClone(entry.pin)])
      ),
    ensure: async (kind, pin) => {
      await options.optimizers.ensure(kind, pin);
    },
    propose: async ({ actor, artifact, pin, operationId, signal }) => {
      await options.authorize(actor);
      const strategy = await options.optimizers.ensure(artifact.draft.kind, pin);
      const snapshot = artifact.candidate!.snapshot;
      const resources = snapshot['resources'] as
        { model?: { catalogId: string; revisionDigest: string } } | undefined;
      const model =
        artifact.draft.kind === 'skill'
          ? (snapshot['model'] as { identifier: string; revisionDigest: string })
          : resources?.model
            ? {
                identifier: resources.model.catalogId,
                revisionDigest: resources.model.revisionDigest
              }
            : undefined;
      if (!model) throw new CreatorError('creator_test_model_required');
      let calls = 0;
      return strategy.propose(
        {
          instruction: String(artifact.content!['instruction']),
          development: artifact.examples.map((example, index) => ({
            id: String(index),
            prompt: example.input,
            checks: [{ expectation: example.expectation }],
            critical: true,
            weight: 1
          })),
          failures: artifact.evidence!.results.flatMap((result, index) =>
            result.passed ? [] : [String(index)]
          ),
          ...(artifact.benchmark?.development
            ? {
                benchmarkFeedback: options.evaluation!.developmentFeedback(
                  artifact.benchmark.development
                )
              }
            : {}),
          iteration: 1
        },
        async (system, data) => {
          if (++calls > 1) throw new CreatorError('creator_optimization_budget_exhausted');
          return options.callModel({
            actor,
            model,
            instructions: [system],
            transcript: [{ role: 'user', content: data }],
            auditRequestId: operationId,
            signal,
            automaticRepair: true,
            responseFormat: 'json_object',
            authorizeRepair: async () => {
              await options.optimizers.ensure(artifact.draft.kind, pin);
            }
          });
        }
      );
    }
  };
}
