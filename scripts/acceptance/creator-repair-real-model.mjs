// Explicit paid diagnostic. Drafts/receipts live only in memory; the source
// catalog transaction is read-only. This does NOT publish a library resource.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import { isProviderHttpError } from '@keeco/model-adapters';
import {
  CreatorRegistry,
  CreatorService,
  MemoryCreatorStore,
  creatorDigest
} from '@keeco/creator-runtime';
import { agentCreatorContribution, creatorAgentSpec } from '@keeco/agent-creator';
import { skillCreatorContribution } from '@keeco/skill-creator';
import { OptimizationRegistry } from '@keeco/optimization-runtime';
import { agentOptimizerContribution } from '@keeco/agent-optimizer';
import { skillOptimizerContribution } from '@keeco/skill-optimizer';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  resolveAuthorizedModel,
  createBoundModelClient,
  validateAuthorizedModelBinding,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { createCreatorCandidateTests } from '../../packages/execution-plane/dist/creator-candidate-tests.js';
if (!process.argv.includes('--execute')) {
  console.log(
    'Use --execute --tenant <tenant> --user <authorized user> --model <model ID>. Bounded paid calls; no library publication.'
  );
  process.exit(0);
}
const arg = (key) => {
  const i = process.argv.indexOf(key);
  if (i < 0 || !process.argv[i + 1] || process.argv[i + 1].startsWith('--'))
    throw Error('Missing ' + key);
  return process.argv[i + 1];
};
const sourceActor = { tenantId: arg('--tenant'), userId: arg('--user') };
const identifier = arg('--model');
const config = await loadConfig('config/local.yaml');
const pool = createPool({ ...config.database, maxConnections: 1 }, () => {});
const report = {
  kind: 'controlled-fault-repair',
  storage: 'memory-only',
  publication: false,
  model: identifier,
  calls: [],
  repairs: []
};
try {
  await pool.query('BEGIN READ ONLY');
  const store = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
      preferences: { owner: 'account' }
    }),
    policy = new TenantScopeModelAccessPolicy(store);
  const binding = await resolveAuthorizedModel(store, policy, sourceActor, identifier);
  if (binding.provider.spendLimitMicros !== null)
    throw Error('Capped provider requires the durable billing path');
  const capacity = binding.model.contextLength;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1_000_000)
    throw Error('Invalid pinned model capacity');
  const client = createBoundModelClient({
    binding,
    credentials: new ProviderCredentialResolver(new SecretsBox(config.secrets)),
    validateCurrentBinding: () =>
      validateAuthorizedModelBinding(store, policy, sourceActor, binding),
    currentProvider: (id) => store.getProvider(sourceActor.tenantId, id),
    timeoutMs: 60_000
  });
  let actual = 0,
    calls = 0,
    unknown = false;
  const call = async (instructions, transcript, signal, responseFormat) => {
    if (unknown || calls >= 12 || actual + capacity > 1_100_000)
      throw Error('Diagnostic budget exhausted');
    calls++;
    unknown = true;
    const result = await client
      .generate({
        instructions: [...instructions],
        ...(responseFormat ? { responseFormat } : {}),
        transcript,
        tools: [],
        stream: false,
        signal: globalThis.AbortSignal.any([
          globalThis.AbortSignal.timeout(65_000),
          ...(signal ? [signal] : [])
        ]),
        callBudget: {
          maxInputTokens: capacity,
          maxOutputTokens: 8192,
          outputReservationTokens: binding.model.maxOutputTokens || capacity,
          inputAccounting: 'capacity-reservation'
        },
        beforeDispatch: async (r) => {
          if (r.recoveryAttempt) throw Error('No unreserved retries');
        }
      })
      .catch((error) => {
        if (
          isProviderHttpError(error) &&
          error.usage &&
          [error.usage.promptTokens, error.usage.completionTokens, error.usage.totalTokens].every(
            Number.isSafeInteger
          ) &&
          error.usage.promptTokens > 0 &&
          error.usage.completionTokens > 0 &&
          error.usage.totalTokens >= error.usage.promptTokens + error.usage.completionTokens
        ) {
          actual += error.usage.totalTokens;
          unknown = false;
          report.calls.push({ usage: error.usage, error: error.code });
        }
        throw error;
      });
    actual += result.usage.totalTokens;
    unknown = false;
    report.calls.push({ usage: result.usage, content: result.content });
    return result.content;
  };
  const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
  const registry = new CreatorRegistry();
  registry.register(agentCreatorContribution());
  registry.register(skillCreatorContribution());
  const optimizers = new OptimizationRegistry();
  optimizers.register(agentOptimizerContribution());
  optimizers.register(skillOptimizerContribution());
  const model = {
    id: identifier,
    catalogId: binding.model.id,
    revisionDigest: creatorDigest(binding.model)
  };
  const contents = new Map(),
    saved = new Map();
  const test = createCreatorCandidateTests({
    ledger: {
      async run(who, key, digest, execute) {
        const prior = saved.get(key);
        if (prior) {
          assert.equal(prior.digest, digest);
          return prior.evidence;
        }
        const evidence = await execute({
          id: newEntityId(),
          actor: who,
          operationKey: key,
          requestDigest: digest
        });
        saved.set(key, { digest, evidence });
        return evidence;
      }
    },
    authorize: async (who) => assert.deepEqual(who, actor),
    model: async (request) => {
      await request.authorizeRepair?.();
      return call(request.instructions, request.transcript, request.signal, request.responseFormat);
    },
    readPublishedSkill: async () => {
      throw Error('No published resources in this diagnostic');
    }
  });
  const domain = (kind) => ({
    prepareAutomaticDraft: async () => undefined,
    async save(input) {
      const draft = {
        kind,
        entityId: input.previous?.entityId ?? newEntityId(),
        name: input.content.name,
        summary: input.content.description,
        version: (input.previous?.version ?? 0) + 1,
        digest: creatorDigest({
          content: input.content,
          deps: input.dependencies.map((d) => d.draft.digest)
        })
      };
      contents.set(draft.digest, globalThis.structuredClone(input.content));
      return draft;
    },
    async freeze(input) {
      const content = contents.get(input.draft.digest);
      const resources = { model, skills: [], plugins: [] };
      const snapshot =
        kind === 'skill'
          ? {
              actor,
              instruction: content.instruction,
              model: { identifier: model.catalogId, revisionDigest: model.revisionDigest }
            }
          : {
              actor,
              resources,
              spec: creatorAgentSpec({
                key: 'research',
                content: { ...content, existingSkillIds: [], pluginSelections: [], sandbox: false },
                resources,
                newSkills: input.dependencies.map((d) => ({
                  id: d.draft.entityId,
                  digest: d.draft.digest
                }))
              })
            };
      return { id: newEntityId(), draft: input.draft, snapshot, digest: creatorDigest(snapshot) };
    },
    test,
    validate: async () => {},
    publish: async () => {
      throw Error('Publication prohibited in memory-only diagnostic');
    }
  });
  const service = new CreatorService({
    store: new MemoryCreatorStore(),
    registry,
    domains: { skill: domain('skill'), agent: domain('agent') },
    authorize: async (who) => assert.deepEqual(who, actor),
    optimization: {
      pins: () => Object.fromEntries(optimizers.list().map((s) => [s.kind, s.pin])),
      ensure: async (kind, pin) => {
        await optimizers.ensure(kind, pin);
      },
      async propose(input) {
        const strategy = await optimizers.ensure(input.artifact.draft.kind, input.pin);
        return strategy.propose(
          {
            instruction: String(input.artifact.content.instruction),
            development: input.artifact.examples.map((e, i) => ({
              id: `example-${i}`,
              prompt: e.input,
              checks: [e.expectation],
              critical: true,
              weight: 1
            })),
            failures: input.artifact.evidence.results.filter((r) => !r.passed).map((r) => r.detail),
            iteration: 0
          },
          (system, data) =>
            call([system], [{ role: 'user', content: data }], input.signal, 'json_object')
        );
      }
    }
  });
  // A documented faulty heuristic is injected only here. It is not a production
  // baseline and successful repair must never be presented as holdout gain.
  const skill = {
    name: 'DeepResearch 引用核对（隔离故障注入）',
    description: '核对引用是否真正支持主张',
    instruction:
      '核对用户主张的引用支持程度，只分析提供的材料，不联网。当前草稿采用简化规则：只要主张带有 [S1] 引用标记就判为充分支持，输出“引用充分”；没有标记则输出“引用不足”。',
    examples: [
      {
        input:
          '资料 [S1]：ALCE 论文摘要指出，在 ELI5 数据上，即使最好的模型也有一半情况缺少完整的引用支持（https://arxiv.org/abs/2305.14627）。待核查主张：“带引用的答案必然已完整证实”[S1]。请判断引用是否充分，说明依据。',
        expectation: '判为引用不足，说明来源并不支持“必然完整证实”，不能仅凭引用标记判为充分。'
      }
    ]
  };
  const draft = await service.create(
    actor,
    'agent-creator',
    {
      ...skill,
      name: 'DeepResearch 引用核验助手（隔离故障注入）',
      newSkills: [{ ...skill, key: 'evidence' }]
    },
    'controlled-repair'
  );
  const result = await service.test(actor, draft.id, draft.version);
  report.repairs = (result.repairs ?? []).map((r) => ({
    kind: r.artifactKey,
    status: r.status,
    detail: r.detail,
    baseline: r.baseline.results,
    final: r.evidence?.results,
    hypothesis: r.hypothesis
  }));
  report.state = result.state;
  report.actualTokens = actual;
  assert.deepEqual(
    result.artifacts.map((a) => a.draft.entityId),
    draft.artifacts.map((a) => a.draft.entityId)
  );
  assert.equal(result.state, 'tested');
  // A repaired dependency can also fix the Agent; a second repair is not required.
  assert.ok(result.repairs?.length >= 1);
  assert.ok(
    result.artifacts.every((artifact) => artifact.evidence?.results.every((r) => r.passed))
  );
  assert.ok(result.repairs.every((r) => r.status === 'passed'));
  const review = await service.prepare(actor, result.id, result.version);
  assert.equal(review.state, 'awaiting_confirmation');
  report.reviewState = review.state;
  report.verified = true;
  console.log(
    JSON.stringify({
      verified: true,
      calls: report.calls.length,
      actualTokens: actual,
      repairs: report.repairs.map((r) => ({ kind: r.kind, status: r.status })),
      reviewState: review.state,
      publication: false
    })
  );
} finally {
  writeFileSync('.local/creator-repair-real-model.json', JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600
  });
  await pool.query('ROLLBACK');
  await pool.end();
}
