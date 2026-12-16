import { snapshotLoadedSkills } from '../packages/execution-plane/src/harness/skill-snapshot.js';
import { newEntityId } from '@keeco/ids';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import { InMemoryModelCatalogStore, ProviderCredentialResolver } from '@keeco/model-gateway';
import { SecretsBox } from '@keeco/secrets';
import { AgentRunOrchestrator } from '@keeco/execution-plane';
import { SqliteDatabase } from '@keeco/storage';
import {
  buildExecutionBinding,
  ExecutionCapacityExceededError,
  isBindingIntact,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunRecord,
  type RunSessionContext,
  type SubmitRunInput
} from '@keeco/agent-runtime';
// Pending A01 export request (same note as the harness/recovery suites): the
// T09 SQLite ledger port ships from packages/plugin-platform, the router from
// packages/execution-plane deep src.
import type { LocalRunLedger } from '@keeco/plugin-platform';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import {
  createBridgedRunRouter,
  type BridgedRunRouterOptions,
  type BridgedRunRoute
} from '../packages/execution-plane/dist/bridged-run-router.js';
import {
  QueuedRunClaimError,
  type AgentRunStartInput
} from '../packages/execution-plane/dist/harness/runs.js';
import type {
  RunPathSelection,
  RunSettlementCallback
} from '../packages/execution-plane/dist/harness/run-orchestrator.js';
import { createPersonalLocalSubmissionResolver } from '../packages/execution-plane/dist/personal-local-session-execution.js';
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import type { SqlSessionStore } from '../packages/plugins/src/modules/sessions/service/src/session-store.js';
import { migrateSessionLogs } from '../packages/plugin-platform/src/runtime-session-schema.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
// Same clock discipline as the recovery suite: seeds use the real current
// time; dead leases are written as the exact durable state an expiry leaves.
const T0 = new Date();

/**
 * E 批 personal-local harness bridge router: the third derivation of
 * the API lane's inline run-routing shape, asserted against the REAL SQLite
 * owner file — real SqliteRunStore rows (sealing, refusal, facts), the REAL
 * LocalRunLedger scan and settlement verdicts, and a REAL sealed
 * execution binding minted by the 二十二轮 submission-resolver fixtures. Only
 * the orchestrator, the generation, the model resolution and the instruction
 * authority are fakes: the router's contract with them is exactly what these
 * tests pin (inputs it builds, branches it takes on their answers), while the
 * orchestrator's own claim/settle semantics are the harness suites' domain.
 *
 * The adopt() half pins the F01.5 seam this slice added: the bridge-side
 * recovery scan (scanBridgeRecoverableRunIds), NOT RunStore.listActiveRunIds
 * — whose bridgeExclusion deliberately hides sealed runs from the legacy
 * loop, which is exactly the set adoption exists to find.
 *
 * NOT RUN during the development freeze; A05 executes it at unified
 * verification.
 */

// ---- 二十二轮 fixtures (copied lean; suites stay deliberately independent) ----

const modelCatalogId = newEntityId();
const providerId = newEntityId();
const tenantId = 'tenant-a';
const workspaceId = 'ws-1';
const userId = 'user-1';
const scope = { tenantId, workspaceId };
const principal: ExecutionPrincipal = {
  tenantId,
  workspaceId,
  subject: { kind: 'user', id: userId },
  source: 'http-session',
  delegatedBy: null
};

/** Seeds exactly one usable tenant model: provider + enabled model + route. */
async function seedCatalog(
  store: InMemoryModelCatalogStore,
  credentials: ProviderCredentialResolver
): Promise<void> {
  await store.createProvider({
    id: providerId,
    tenantId,
    providerKey: 'loopback',
    name: 'Loopback',
    baseUrl: 'http://127.0.0.1:9/v1',
    credentialRef: credentials.seal('sk-local-only'),
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await store.createModel({
    id: modelCatalogId,
    tenantId,
    providerId: providerId,
    ownerUserId: null,
    modelId: 'gpt-loopback',
    legacyModelIds: [],
    upstreamModelId: 'gpt-loopback-upstream',
    upstreamModelName: null,
    baseModelName: null,
    name: 'Loopback',
    modelVendor: null,
    modelTypes: [],
    modelFeatures: [],
    protocolCapabilities: null,
    webSearchEnabled: false,
    contextLength: null,
    maxOutputTokens: null,
    modelSource: null,
    pricing: null,
    status: 'enabled'
  });
  await store.syncDefaultRoute({
    tenantId,
    modelCatalogId: modelCatalogId,
    providerId: providerId,
    upstreamModelId: 'gpt-loopback-upstream',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
}

/** A REAL intact binding over the host's own catalog — what submitRun seals. */
async function mintBinding(): Promise<ExecutionBinding> {
  const catalog = new InMemoryModelCatalogStore();
  const credentials = new ProviderCredentialResolver(new SecretsBox({ allowDevFallback: true }));
  await seedCatalog(catalog, credentials);
  const resolver = createPersonalLocalSubmissionResolver({
    catalog,
    credentials,
    identity: {
      getUser: async (id: string) => (id === userId ? { status: 'active' } : null)
    },
    targets: [],
    scope
  });
  const result = await resolver.resolveForSubmission({
    submission: {
      idempotencyKey: 'bridge:binding_1',
      prompt: '你好',
      tools: [],
      budget: { runDeadlineMs: 60_000 }
    },
    principal,
    scope,
    agent: null,
    existing: null
  });
  if (!result.ok) throw new Error(`binding refused: ${JSON.stringify(result)}`);
  expect(isBindingIntact(result.binding)).toBe(true);
  return result.binding;
}

// ---- fakes (the router's contract surface only) ----

/** The router only null-checks and forwards agentOptions; it reads no field. */
type FakeAgentOptions = AgentRunStartInput['agentOptions'];

const fakeOrchestrator = () => {
  const log = {
    inputs: [] as AgentRunStartInput[],
    settlements: [] as RunSettlementCallback[],
    deliveries: [] as { runId: string; inputId: string; text: string }[],
    selectImpl: null as null | ((input: AgentRunStartInput) => Promise<RunPathSelection>),
    deliverResult: true
  };
  const orchestrator: BridgedRunRouterOptions['orchestrator'] = {
    canServeBinding: () => true,
    selectOrCreate: async (input, onSettled) => {
      log.inputs.push(input);
      if (onSettled) log.settlements.push(onSettled);
      if (log.selectImpl) return log.selectImpl(input);
      // The router reads only `path` off the selection — the run handle and
      // ids are the real orchestrator's business.
      return { path: 'bridge' } as RunPathSelection;
    },
    deliver: async (runId, inputId, text) => {
      log.deliveries.push({ runId, inputId, text });
      return log.deliverResult;
    }
  };
  return { orchestrator, log };
};

const claimError = (
  reason: 'writer-conflict' | 'already-advancing' | 'wrong-publication' | 'terminal' | 'not-found',
  extra: Record<string, unknown> = {}
): QueuedRunClaimError =>
  new QueuedRunClaimError({
    runId: newEntityId(),
    runtimeSessionId: 'personal-local-run_b1',
    reason,
    publicationId: 'pub-local',
    ...extra
  } as ConstructorParameters<typeof QueuedRunClaimError>[0]);

// ---- suite ----

describe('execution: personal local harness bridge router (E 批 third derivation)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteRunStore;
  let ledger: LocalRunLedger;
  let sealedBinding: ExecutionBinding;
  const agentOptions: FakeAgentOptions = { model: 'gpt-loopback' } as unknown as FakeAgentOptions;
  let fake: ReturnType<typeof fakeOrchestrator>;

  const seedRun = async (overrides: Partial<SubmitRunInput> = {}): Promise<RunRecord> => {
    const suffix = newEntityId();
    const submitted = await store.submitRun({
      runId: newEntityId(),
      taskId: newEntityId(),
      tenantId,
      workspaceId,
      authority: 'local',
      idempotencyKey: `op-b-${suffix}`,
      idempotencyDigest: `d-b-${suffix}`,
      prompt: 'bridge me',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: null,
      history: null,
      now: T0,
      ...overrides
    });
    if (submitted.outcome !== 'created') throw new Error(`seed rejected: ${submitted.outcome}`);
    return submitted.run;
  };

  const harnessSeed = (overrides: Partial<SubmitRunInput> = {}) =>
    seedRun({ executionKind: 'harness', binding: sealedBinding, ...overrides });

  const sealComposition = async (runId: string, publicationId: string): Promise<void> => {
    await database.query(
      'UPDATE agent_runs SET composition_publication_id = ?, composition_generation = 1 WHERE id = ?',
      [publicationId, runId]
    );
  };

  const claimInput = (runId: string, runtimeSessionId: string) => ({
    tenantId,
    conversationId: `conv:${runtimeSessionId}`,
    runId,
    runtimeSessionId,
    publicationId: 'pub-local',
    generationId: 'gen-local',
    createdAt: T0.toISOString()
  });

  const makeRouter = (
    over: {
      generation?: BridgedRunRouterOptions['generation'];
      canServe?: BridgedRunRouterOptions['canServe'];
      toolPreparation?: BridgedRunRouterOptions['toolPreparation'];
      agentOptionsOf?: BridgedRunRouterOptions['agentOptionsOf'];
      instructions?: BridgedRunRouterOptions['instructions'];
      scan?: BridgedRunRouterOptions['scanRecoverable'];
      sessions?: BridgedRunRouterOptions['sessions'];
      skillMetadata?: BridgedRunRouterOptions['skillMetadata'];
      historyContext?: BridgedRunRouterOptions['historyContext'];
      prefix?: string;
    } = {}
  ) => {
    const routes: {
      runId: string;
      outcome: BridgedRunRoute | 'refused';
      note?: string | undefined;
    }[] = [];
    const router = createBridgedRunRouter({
      orchestrator: fake.orchestrator,
      ledger,
      runs: store,
      generation: over.generation ?? (() => ({ id: 'gen-local', publicationId: 'pub-local' })),
      ...(over.canServe ? { canServe: over.canServe } : {}),
      ...(over.toolPreparation ? { toolPreparation: over.toolPreparation } : {}),
      agentOptionsOf:
        over.agentOptionsOf ??
        ((binding: ExecutionBinding) =>
          binding.bindingId === sealedBinding.bindingId ? agentOptions : null),
      ...(over.instructions ? { instructions: over.instructions } : {}),
      scanRecoverable:
        over.scan ?? ((limit: number) => ledger.scanBridgeRecoverableRunIds({ limit })),
      ...(over.sessions ? { sessions: over.sessions } : {}),
      ...(over.skillMetadata ? { skillMetadata: over.skillMetadata } : {}),
      ...(over.historyContext ? { historyContext: over.historyContext } : {}),
      ...(over.prefix ? { prefix: over.prefix } : {}),
      onRoute: (runId, outcome, note) => {
        routes.push({ runId, outcome, note });
      }
    });
    return { router, routes };
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-bridge-router-'));
    database = await SqliteDatabase.open(join(directory, 'authority.db'));
    store = await SqliteRunStore.open(database);
    // The session-log tables of the runtime-sessions domain plus the
    // session_aliases projection revalidateRun's agent-execution lookup resolves
    // at prepare time — without the table the port fails closed by design.
    await migrateSessionLogs(database);
    await database.transaction([
      {
        sql: `CREATE TABLE IF NOT EXISTS session_aliases (
          session_id TEXT NOT NULL, source_kind TEXT NOT NULL
        )`,
        script: false
      }
    ]);
    ledger = localRunLedger(database);
    sealedBinding = await mintBinding();
    fake = fakeOrchestrator();
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  // ---- decision order (the ordering-fix pin) ----

  it('routes a direct delegation to its bound tool driver and keeps unknown kinds pending', async () => {
    const binding = {
      ...sealedBinding,
      model: null,
      skills: [],
      tools: [{ ...sealedBinding.tools[0], capability: 'external.codex.run' }]
    } as ExecutionBinding;
    const run = await seedRun({ executionKind: 'legacy', binding });
    const { router } = makeRouter({
      agentOptionsOf: () => {
        throw Error('Unexpected model lookup');
      }
    });
    await expect(router.route(run.id)).resolves.toBe('legacy');
    await sealComposition(run.id, 'pub-other');
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    await sealComposition(run.id, 'pub-local');
    await database.query("UPDATE agent_runs SET execution_kind='future' WHERE id=?", [run.id]);
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    expect(await store.getRun(run.id)).toMatchObject({
      executionKind: 'future',
      status: 'pending'
    });
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('waits on a sealed publication this host cannot serve BEFORE testing binding resolution — no terminal refusal over a topology fact', async () => {
    const run = await harnessSeed();
    await sealComposition(run.id, 'pub-other');
    // Even with model resolution returning null, the seal wait comes first: a
    // naive order would refuse this run terminally; the sealing process may
    // still come back.
    const { router, routes } = makeRouter({ agentOptionsOf: () => null });
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    const after = await store.getRun(run.id);
    expect(after?.status).toBe('pending');
    expect(after?.failure).toBeNull();
    expect(routes[0]?.note).toContain('pub-other');
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('refuses a bridge-sealed run with an unresolvable binding TERMINALLY (R09.2) — the durable condition no process can serve', async () => {
    const run = await harnessSeed();
    const { router, routes } = makeRouter({ agentOptionsOf: () => null });
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    const after = await store.getRun(run.id);
    expect(after?.status).toBe('failed');
    expect(after?.failure?.code).toBe('model_unavailable');
    expect(after?.failure?.message).toContain('R09.2');
    expect(routes.some((r) => r.outcome === 'refused' && r.note?.includes('applied'))).toBe(true);
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('keeps a legacy-identity run with no resolvable binding on the legacy loop — never refused, never claimed', async () => {
    const run = await seedRun({ binding: null });
    const { router } = makeRouter({ agentOptionsOf: () => null });
    await expect(router.route(run.id)).resolves.toBe('legacy');
    expect((await store.getRun(run.id))?.status).toBe('pending');
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('routes a resolvable binding with no active generation by identity: harness waits, legacy proceeds', async () => {
    const harnessRun = await harnessSeed();
    const legacyRun = await seedRun({ binding: sealedBinding });
    const { router } = makeRouter({ generation: () => null });
    await expect(router.route(harnessRun.id)).resolves.toBe('unrouted');
    await expect(router.route(legacyRun.id)).resolves.toBe('legacy');
    expect((await store.getRun(harnessRun.id))?.status).toBe('pending');
    expect(fake.log.inputs).toHaveLength(0);
  });

  // ---- bridge path: ownership, delivery ----

  it('claims onto the bridge with pinned ownership naming and delivers the accepted prompt as the first input', async () => {
    const run = await harnessSeed();
    const { router } = makeRouter();
    await expect(router.route(run.id)).resolves.toBe('bridge');
    expect(fake.log.inputs).toHaveLength(1);
    const input = fake.log.inputs[0]!;
    expect(input.ownership).toMatchObject({
      tenantId,
      conversationId: `personal-local:${run.id}`,
      runId: run.id,
      runtimeSessionId: `personal-local-${run.id}`,
      publicationId: 'pub-local',
      generationId: 'gen-local'
    });
    expect(input.ownership.createdAt).toBe(run.createdAt.toISOString());
    expect(input.resume).toBe(false);
    expect(input.executionBinding?.bindingId).toBe(sealedBinding.bindingId);
    expect(input.agentOptions).toBe(agentOptions);
    expect(input.skills).toBeUndefined();
    expect(fake.log.deliveries).toEqual([{ runId: run.id, inputId: 'initial', text: 'bridge me' }]);
  });

  it('honors the ownership prefix option and pins the run seal over the process default', async () => {
    const run = await harnessSeed();
    await sealComposition(run.id, 'pub-local');
    const { router } = makeRouter({ prefix: 'edge' });
    await expect(router.route(run.id)).resolves.toBe('bridge');
    const input = fake.log.inputs[0]!;
    expect(input.ownership.conversationId).toBe(`edge:${run.id}`);
    expect(input.ownership.runtimeSessionId).toBe(`edge-${run.id}`);
    expect(input.ownership.publicationId).toBe('pub-local');
  });

  it('leaves a Cordis session unclaimed on a worker without a session loader', async () => {
    const run = await harnessSeed({
      binding: buildExecutionBinding({
        ...sealedBinding,
        pluginComposition: [
          {
            selection: {
              cordis: { sourceNamespace: 'keeco', packageKey: 'example' },
              operations: []
            },
            version: '1',
            entry: { id: 'entry', name: 'example' },
            provide: [],
            inject: []
          }
        ]
      })
    });
    const worker = new AgentRunOrchestrator({ bootstrap: { activeGeneration: undefined }, ledger });
    fake.orchestrator.canServeBinding = (binding) => worker.canServeBinding(binding);
    const { router } = makeRouter({ prefix: 'automation' });
    expect(await router.adopt()).toBe(0);
    expect(fake.log.inputs).toHaveLength(0);
    expect((await store.getRun(run.id))?.status).toBe('pending');
    expect(await ledger.resolveSessionForRun(run.id)).toBeNull();
  });

  it('resumes an expired worker session under its stored identity on an API host', async () => {
    const run = await harnessSeed();
    const existing = claimInput(run.id, `automation-${run.id}`);
    const claim = await ledger.claimQueuedRun(existing);
    if (!claim.claimed) throw new Error('initial claim failed');
    await ledger.releaseWriter({ ...existing, writerFence: claim.fence });
    fake.log.selectImpl = async (input) => {
      expect(input.ownership).toMatchObject({
        runtimeSessionId: existing.runtimeSessionId,
        conversationId: existing.conversationId
      });
      const next = await ledger.claimQueuedRun(input.ownership);
      expect(next).toMatchObject({ claimed: true, transitioned: false });
      return { path: 'bridge' } as RunPathSelection;
    };
    expect(await makeRouter({ prefix: 'api' }).router.route(run.id)).toBe('bridge');
    expect((await ledger.resolveSessionForRun(run.id))?.writerFence).not.toBe(claim.fence);
  });

  it('delivers nothing for an empty accepted prompt — no fabricated first input', async () => {
    const run = await harnessSeed({ prompt: '' });
    const { router } = makeRouter();
    await expect(router.route(run.id)).resolves.toBe('bridge');
    expect(fake.log.deliveries).toHaveLength(0);
  });

  it('routes a missing run row as unrouted with an honest note — no verdict over nothing', async () => {
    const { router, routes } = makeRouter();
    await expect(router.route('run_ghost')).resolves.toBe('unrouted');
    expect(routes[0]?.note).toContain('missing');
  });

  // ---- settlement callback over the REAL ledger verdicts ----

  it('settlement returns on run-not-running: a never-advanced row stays untouched', async () => {
    const run = await harnessSeed();
    const { router } = makeRouter();
    await router.route(run.id);
    const settle = fake.log.settlements[0]!;
    await expect(settle(run.id, { writerFence: 'fence-irrelevant' })).resolves.toBeUndefined();
    expect((await store.getRun(run.id))?.status).toBe('pending');
  });

  it('settlement settles a claimed running run as failed with no durable receipt (idle quiescence is not success)', async () => {
    const run = await harnessSeed();
    const claim = await ledger.claimQueuedRun(claimInput(run.id, `personal-local-${run.id}`));
    expect(claim.claimed).toBe(true);
    expect((await store.getRun(run.id))?.status).toBe('running');
    const { router } = makeRouter();
    await router.route(run.id);
    const settle = fake.log.settlements[0]!;
    const ownership = await ledger.resolveRunForSession(`personal-local-${run.id}`);
    expect(ownership).not.toBeNull();
    await expect(settle(run.id, { writerFence: ownership!.writerFence })).resolves.toBeUndefined();
    const after = await store.getRun(run.id);
    expect(after?.status).toBe('failed');
    expect(after?.failure?.code).toBe('bridge_settled_failed');
  });

  it('settlement THROWS on writer-lost: a fenced-out holder must retry, never swallow', async () => {
    const run = await harnessSeed();
    const claim = await ledger.claimQueuedRun(claimInput(run.id, `personal-local-${run.id}`));
    expect(claim.claimed).toBe(true);
    const { router } = makeRouter();
    await router.route(run.id);
    const settle = fake.log.settlements[0]!;
    await expect(settle(run.id, { writerFence: 'fence-not-mine' })).rejects.toThrow(
      /settlement blocked \(writer-lost\)/
    );
    expect((await store.getRun(run.id))?.status).toBe('running');
  });

  it.each([
    { prefix: 'automation', controlFailure: 'execution_blocked' },
    {
      prefix: 'acp',
      controlFailure: 'upstream unavailable',
      failureCode: 'TIMEOUT',
      failureRetryCount: 2
    }
  ])(
    'honors a $prefix control failure after a successful model receipt',
    async ({ prefix, ...failure }) => {
      const run = await harnessSeed();
      const { router } = makeRouter({ prefix });
      await router.route(run.id);
      const input = fake.log.inputs[0]!.ownership;
      const claim = await ledger.claimQueuedRun(input);
      if (!claim.claimed) throw new Error('initial claim failed');
      const ownership = { ...input, writerFence: claim.fence };
      const dispatch = {
        providerOrTool: 'fixture',
        kind: 'model' as const,
        callId: newEntityId(),
        attemptId: newEntityId()
      };
      expect(await ledger.beginDispatch({ ...dispatch, ownership })).toMatchObject({
        state: 'new'
      });
      await ledger.recordReceipt(
        {
          ...dispatch,
          runId: run.id,
          dispatchState: 'in-flight',
          writerFence: claim.fence,
          intentRecordedAt: T0.toISOString()
        },
        { outcome: 'succeeded', result: { text: 'unverified' } }
      );
      await fake.log.settlements[0]!(run.id, {
        writerFence: claim.fence,
        ...failure
      });
      expect(await store.getRun(run.id)).toMatchObject({
        status: 'failed',
        failure: {
          message: failure.controlFailure,
          ...('failureCode' in failure
            ? { code: failure.failureCode, retryCount: failure.failureRetryCount }
            : {})
        }
      });
    }
  );

  // ---- typed claim refusals ----

  it('classifies writer-conflict as bridge: another holder owns the run on ITS bridge loop', async () => {
    const run = await harnessSeed();
    fake.log.selectImpl = async () => {
      throw claimError('writer-conflict', { currentFence: 'fence-x' });
    };
    const { router, routes } = makeRouter();
    await expect(router.route(run.id)).resolves.toBe('bridge');
    expect(routes[0]?.note).toContain('fence-x');
    expect((await store.getRun(run.id))?.status).toBe('pending');
    expect(fake.log.deliveries).toHaveLength(0);
  });

  it('classifies already-advancing by identity: harness waits unrouted, legacy belongs to the legacy loop', async () => {
    const harnessRun = await harnessSeed();
    const legacyRun = await seedRun({ binding: sealedBinding });
    fake.log.selectImpl = async () => {
      throw claimError('already-advancing');
    };
    const { router } = makeRouter();
    await expect(router.route(harnessRun.id)).resolves.toBe('unrouted');
    await expect(router.route(legacyRun.id)).resolves.toBe('legacy');
  });

  it('waits unrouted on wrong-publication and terminal refusals', async () => {
    const run = await harnessSeed();
    fake.log.selectImpl = async () => {
      throw claimError('wrong-publication', { sealedPublicationId: 'pub-seal' });
    };
    const { router, routes } = makeRouter();
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    expect(routes[0]?.note).toContain('pub-seal');
    fake.log.selectImpl = async () => {
      throw claimError('terminal');
    };
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    expect(fake.log.deliveries).toHaveLength(0);
  });

  it('rethrows not-found (a ledger integrity problem) and waits on capacity exhaustion', async () => {
    const run = await harnessSeed();
    fake.log.selectImpl = async () => {
      throw claimError('not-found');
    };
    const { router } = makeRouter();
    await expect(router.route(run.id)).rejects.toMatchObject({
      detail: { reason: 'not-found' }
    });
    fake.log.selectImpl = async () => {
      throw new ExecutionCapacityExceededError();
    };
    await expect(router.route(run.id)).resolves.toBe('unrouted');
  });

  // ---- R09.5 skill pins fail closed ----

  const pinSkillOnRow = async (runId: string): Promise<void> => {
    const pinned: ExecutionBinding = {
      ...sealedBinding,
      skills: [
        {
          skillId: 'sk_1',
          revisionId: 'rev_1',
          revisionSourceDigest: 'd-src',
          manifestDigest: 'd-man',
          entryContentDigest: 'd-entry'
        }
      ]
    };
    await database.query('UPDATE agent_runs SET binding = ? WHERE id = ?', [
      JSON.stringify(pinned),
      runId
    ]);
  };

  it('only fails a permanently invalid model after acquiring the abandoned writer', async () => {
    const run = await harnessSeed();
    const ownership = claimInput(run.id, newEntityId());
    const claim = await ledger.claimQueuedRun(ownership);
    if (!claim.claimed) throw new Error('initial claim failed');
    const { router, routes } = makeRouter({ agentOptionsOf: () => null });
    await router.route(run.id);
    expect(routes.at(-1)?.outcome).toBe('unrouted');
    expect((await store.getRun(run.id))?.status).toBe('running');
    await ledger.releaseWriter({ ...ownership, writerFence: claim.fence });
    await makeRouter({ agentOptionsOf: () => undefined }).router.route(run.id);
    expect((await store.getRun(run.id))?.status).toBe('running');
    await router.route(run.id);
    expect(routes.at(-1)?.outcome).toBe('refused');
    expect(await store.getRun(run.id)).toMatchObject({
      status: 'failed',
      failure: { code: 'recovery_unavailable' }
    });
    expect(await ledger.renewWriter((await ledger.resolveSessionForRun(run.id))!)).toBe(false);
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('never applies an old refusal to a later execution generation', async () => {
    const run = await harnessSeed();
    const ownership = claimInput(run.id, newEntityId());
    const advance = async () => {
      const claim = await ledger.claimQueuedRun(ownership);
      if (!claim.claimed) throw new Error('claim failed');
      await ledger.releaseWriter({ ...ownership, writerFence: claim.fence });
    };
    await advance();
    const { router, routes } = makeRouter({
      agentOptionsOf: async () => {
        await advance();
        return null;
      }
    });
    await router.route(run.id);
    expect(routes.at(-1)?.outcome).toBe('unrouted');
    expect((await store.getRun(run.id))?.status).toBe('running');
  });

  it('keeps a recoverable skill read failure distinct from a revoked skill', async () => {
    const run = await harnessSeed();
    await pinSkillOnRow(run.id);
    const ownership = claimInput(run.id, newEntityId());
    const claim = await ledger.claimQueuedRun(ownership);
    if (!claim.claimed) throw new Error('initial claim failed');
    await ledger.releaseWriter({ ...ownership, writerFence: claim.fence });
    for (const reason of ['missing_service', 'skill_bytes_missing', 'skill_revoked'] as const) {
      const { router } = makeRouter({
        instructions: { instructionsFor: async () => ({ ok: false, reason, message: reason }) }
      });
      await router.route(run.id);
      expect((await store.getRun(run.id))?.status).toBe(
        reason === 'skill_revoked' ? 'failed' : 'running'
      );
    }
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('does not mark an installed skill as permanently revoked on an ambiguous admission failure', async () => {
    const run = await harnessSeed();
    await pinSkillOnRow(run.id);
    const binding = (await store.getRun(run.id))!.binding!;
    const storeInstallation = {
      installationId: newEntityId(),
      installationRevisionId: newEntityId(),
      itemId: newEntityId(),
      versionId: newEntityId(),
      artifactDigest: 'artifact',
      publicationDigest: 'publication'
    };
    await database.query('UPDATE agent_runs SET binding = ? WHERE id = ?', [
      JSON.stringify({ ...binding, skills: [{ ...binding.skills[0], storeInstallation }] }),
      run.id
    ]);
    const { router } = makeRouter({
      instructions: {
        instructionsFor: async () => ({
          ok: false,
          reason: 'skill_revoked',
          message: 'admission failed'
        })
      }
    });
    expect(await router.adopt()).toBe(0);
    expect((await store.getRun(run.id))?.status).toBe('pending');
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('refuses a pinned binding with no instruction authority — fail closed, zero model requests', async () => {
    const run = await harnessSeed();
    await pinSkillOnRow(run.id);
    const { router } = makeRouter();
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    const after = await store.getRun(run.id);
    expect(after?.status).toBe('failed');
    expect(after?.failure?.message).toContain('Skill instruction authority unavailable');
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('refuses a pinned binding when the instruction authority itself refuses, with that refusal reason', async () => {
    const run = await harnessSeed();
    await pinSkillOnRow(run.id);
    const { router } = makeRouter({
      instructions: {
        instructionsFor: async () => ({
          ok: false as const,
          reason: 'skill_revoked' as const,
          message: 'revoked upstream'
        })
      }
    });
    await expect(router.route(run.id)).resolves.toBe('unrouted');
    const after = await store.getRun(run.id);
    expect(after?.status).toBe('failed');
    expect(after?.failure?.message).toContain('skill_revoked');
    expect(fake.log.inputs).toHaveLength(0);
  });

  it('joins verified skill documents onto the bridge start when the authority answers', async () => {
    const run = await harnessSeed();
    await pinSkillOnRow(run.id);
    const seen: string[] = [];
    const { router } = makeRouter({
      instructions: {
        instructionsFor: async (binding) => {
          seen.push(binding.bindingId);
          return {
            ok: true as const,
            instructions: [{ revisionId: 'rev_1', text: 'SKILL DOCS', sourceTrust: 'hub' as const }]
          };
        }
      }
    });
    await expect(router.route(run.id)).resolves.toBe('bridge');
    expect(seen).toEqual([sealedBinding.bindingId]);
    const input = fake.log.inputs[0]!;
    expect(input.skills?.pinned).toEqual([{ skillId: 'sk_1', revisionId: 'rev_1' }]);
    await expect(input.skills!.load()).resolves.toEqual([
      { revisionId: 'rev_1', text: 'SKILL DOCS', sourceTrust: 'hub' }
    ]);
  });

  it.each([false, true])(
    'loads application-only instructions or refuses without authority (authority=%s)',
    async (available) => {
      const run = await harnessSeed();
      const pin = {
        application: {
          kind: 'invocation' as const,
          installationId: newEntityId(),
          versionId: newEntityId(),
          revisionId: newEntityId(),
          capabilityId: newEntityId(),
          componentKey: 'review',
          controlRevision: 1
        },
        artifactDigest: 'a'.repeat(64),
        entry: 'skills/review/SKILL.md',
        entryDigest: 'b'.repeat(64)
      };
      await database.query('UPDATE agent_runs SET binding = ? WHERE id = ?', [
        JSON.stringify({ ...sealedBinding, skills: [], applicationInstructions: [pin] }),
        run.id
      ]);
      const documents = [
        {
          revisionId: pin.application.capabilityId,
          text: 'APPLICATION SKILL',
          sourceTrust: 'external' as const
        }
      ];
      const { router } = makeRouter(
        available
          ? {
              instructions: {
                instructionsFor: async (binding) => {
                  expect(binding.applicationInstructions).toEqual([pin]);
                  return { ok: true as const, instructions: documents };
                }
              }
            }
          : {}
      );
      await expect(router.route(run.id)).resolves.toBe(available ? 'bridge' : 'unrouted');
      if (available) {
        const input = fake.log.inputs[0]!;
        expect(input.skills?.pinned).toEqual([]);
        await expect(input.skills!.load()).resolves.toEqual(documents);
      } else {
        expect((await store.getRun(run.id))?.failure?.message).toContain(
          'Skill instruction authority unavailable'
        );
        expect(fake.log.inputs).toHaveLength(0);
      }
    }
  );

  // ---- F01.5 adoption: the bridge-side recovery scan ----

  it('lets only one host claim the same recoverable run', async () => {
    const next = await harnessSeed();
    const other = localRunLedger(database);
    const candidates = await Promise.all(
      [ledger, other].map((host) => host.scanBridgeRecoverableRunIds({ limit: 1 }))
    );
    expect(candidates).toEqual([[next.id], [next.id]]);
    const claims = await Promise.all(
      [ledger, other].map((host) => host.claimQueuedRun(claimInput(next.id, 'next-session')))
    );
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
  });

  it('scanBridgeRecoverableRunIds finds pending and dead-lease harness runs, never legacy or live-lease holds, with the seal filter honored', async () => {
    await harnessSeed({ runId: 'run_a1', taskId: 'task_a1' }); // pending harness
    await seedRun({ runId: 'run_a2', taskId: 'task_a2' }); // legacy — excluded
    const live = await harnessSeed({ runId: 'run_a3', taskId: 'task_a3' });
    const claim3 = await ledger.claimQueuedRun(claimInput(live.id, 'holder-a3'));
    expect(claim3.claimed).toBe(true); // running + LIVE lease — excluded
    const dead = await harnessSeed({ runId: 'run_a4', taskId: 'task_a4' });
    const claim4 = await ledger.claimQueuedRun(claimInput(dead.id, 'holder-a4'));
    expect(claim4.claimed).toBe(true); // running + dead lease — adoptable
    await database.query(
      'UPDATE agent_session_mappings SET lease_expires_at = ? WHERE runtime_session_id = ?',
      [new Date(Date.now() - 1_000).toISOString(), 'holder-a4']
    );
    const foreign = await harnessSeed({ runId: 'run_a5', taskId: 'task_a5' });
    await sealComposition(foreign.id, 'pub-other'); // sealed elsewhere
    await sealComposition('run_a1', 'pub-local');
    await sealComposition('run_a4', 'pub-local');

    // Unfiltered: the foreign-sealed pending run is admitted too — the scan
    // nominates; route() classifies what this host cannot serve.
    expect(await ledger.scanBridgeRecoverableRunIds({})).toEqual(['run_a1', 'run_a4', 'run_a5']);
    expect(await ledger.scanBridgeRecoverableRunIds({ publicationId: 'pub-local' })).toEqual([
      'run_a1',
      'run_a4'
    ]);
    expect(await ledger.scanBridgeRecoverableRunIds({ publicationId: 'pub-other' })).toEqual([
      'run_a5'
    ]);
  });

  it('adopt() re-routes only the scan nominees through the same route() — the scan never starts anything itself', async () => {
    await harnessSeed({ runId: 'run_a1', taskId: 'task_a1' });
    await seedRun({ runId: 'run_a2', taskId: 'task_a2' });
    const live = await harnessSeed({ runId: 'run_a3', taskId: 'task_a3' });
    expect((await ledger.claimQueuedRun(claimInput(live.id, 'holder-a3'))).claimed).toBe(true);
    const dead = await harnessSeed({ runId: 'run_a4', taskId: 'task_a4' });
    expect((await ledger.claimQueuedRun(claimInput(dead.id, 'holder-a4'))).claimed).toBe(true);
    await database.query(
      'UPDATE agent_session_mappings SET lease_expires_at = ? WHERE runtime_session_id = ?',
      [new Date(Date.now() - 1_000).toISOString(), 'holder-a4']
    );

    const { router, routes } = makeRouter();
    await expect(router.adopt()).resolves.toBe(2);
    expect(routes.map((r) => r.runId)).toEqual(['run_a1', 'run_a4']);
    expect(routes.every((r) => r.outcome === 'bridge')).toBe(true);
    // The live hold and the legacy run were never even nominated.
    expect(fake.log.deliveries.map((d) => d.runId).sort()).toEqual(['run_a1', 'run_a4']);
    expect((await store.getRun(live.id))?.status).toBe('running');
  });

  it('forwards the composed history context only alongside a sessionContext — the API lane pairing', async () => {
    const historyContext = {
      assemble: async () => ({ text: '', validate: async () => undefined })
    } as BridgedRunRouterOptions['historyContext'];
    const ctx: RunSessionContext = {
      sessionId: 'sess_h',
      policyRevision: 0,
      digest: 'd-hist',
      sourceInputSeq: 1,
      sections: []
    };
    const withContext = await harnessSeed({ sessionContext: ctx });
    const limitedHost = makeRouter({
      prefix: 'acp',
      canServe: ({ input }) => !input.sessionContext,
      agentOptionsOf: () => null
    });
    expect(await limitedHost.router.route(withContext.id)).toBe('unrouted');
    expect((await store.getRun(withContext.id))?.status).toBe('pending');
    const toolPreparation = { prepare: async () => ({ kind: 'allow' as const }) };
    const { router } = makeRouter({ prefix: 'automation', historyContext, toolPreparation });
    await expect(router.route(withContext.id)).resolves.toBe('bridge');
    expect(fake.log.inputs[0]!.sessionContext).toEqual(ctx);
    expect(fake.log.inputs[0]!.historyContext).toBe(historyContext);
    expect(fake.log.inputs[0]!.toolPreparation).toBe(toolPreparation);
    // No sessionContext ⇒ nothing to project: the seam stays off the input
    // even when provided, and the harness renders raw sealed sections.
    const bare = await harnessSeed({ runId: 'run_bare', taskId: 'task_bare' });
    await expect(router.route(bare.id)).resolves.toBe('bridge');
    expect(fake.log.inputs[1]!.sessionContext).toBeUndefined();
    expect(fake.log.inputs[1]!.historyContext).toBeUndefined();
  });

  // ---- E 批 session skill-adoption writes (the onApplied fact) ----

  describe('session skill adoption leaves one idempotent timeline fact per applied pin', () => {
    let sessionsDatabase: SqliteDatabase;
    let sessions: SqlSessionStore;

    beforeEach(async () => {
      // The router's contract is the appendEvents PORT the composition
      // hands it; the composition roots point both stores at one owner
      // file, but this suite's run-side database carries the reduced
      // session_aliases probe table revalidateRun's prepare-time EXISTS
      // needs — a shape that predates and differs from the sessions-service
      // DDL. So the REAL store gets its own real database file with its own
      // initialize() DDL; createSession/appendEvents below are the store's
      // real write surfaces, nothing faked.
      sessionsDatabase = await SqliteDatabase.open(join(directory, 'sessions.db'));
      sessions = await openSqliteSessionStore(sessionsDatabase);
      await sessions.createSession({
        sessionId: 'sess_adopt',
        tenantId,
        workspaceId,
        ownerType: 'human',
        ownerId: userId,
        title: 'adoption suite',
        now: T0
      });
    });

    afterEach(async () => {
      await sessionsDatabase.close();
    });

    const sessionContextOf = (seq: number, answering?: number): RunSessionContext => ({
      sessionId: 'sess_adopt',
      policyRevision: 0,
      digest: 'd-adopt-ctx',
      sourceInputSeq: seq,
      ...(answering !== undefined ? { answeringInputSeq: answering } : {}),
      sections: []
    });

    const routedPinnedRun = async (
      over: {
        runId?: string;
        sessionContext?: RunSessionContext;
        sessions?: BridgedRunRouterOptions['sessions'];
        skillMetadata?: BridgedRunRouterOptions['skillMetadata'];
      } = {}
    ): Promise<RunRecord> => {
      const run = await harnessSeed({
        runId: over.runId ?? 'run_b1',
        taskId: over.runId ?? 'task_b1',
        ...(over.sessionContext ? { sessionContext: over.sessionContext } : {})
      });
      await pinSkillOnRow(run.id);
      const { router } = makeRouter({
        instructions: {
          instructionsFor: async () => ({
            ok: true as const,
            instructions: [{ revisionId: 'rev_1', text: 'SKILL DOCS' }]
          })
        },
        ...(over.sessions ? { sessions: over.sessions } : {}),
        ...(over.skillMetadata ? { skillMetadata: over.skillMetadata } : {})
      });
      await expect(router.route(run.id)).resolves.toBe('bridge');
      return run;
    };

    it('leaves onApplied unwired with no session writer — the fact is simply not produced', async () => {
      await routedPinnedRun({ sessionContext: sessionContextOf(3) });
      expect(fake.log.inputs[0]!.skills!.onApplied).toBeUndefined();
      expect((await sessions.listEvents({ tenantId }, 'sess_adopt', {})).events).toHaveLength(0);
    });

    it('writes one skill.applied event per applied pin through the REAL store — idempotent across setup replay', async () => {
      const run = await routedPinnedRun({
        sessionContext: sessionContextOf(3, 7),
        sessions
      });
      // The harness fires onApplied at the end of the agent setup, on create
      // AND resume — invoked directly here because the orchestrator is the
      // fake; the timing contract is the harness suites' pin, the WIRING is
      // this suite's.
      const onApplied = fake.log.inputs[0]!.skills!.onApplied!;
      await onApplied(
        snapshotLoadedSkills(
          fake.log.inputs[0]!.skills!.pinned,
          await fake.log.inputs[0]!.skills!.load()
        )
      );
      const { events } = await sessions.listEvents({ tenantId }, 'sess_adopt', {});
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.type).toBe('skill.applied');
      expect(event.eventId).toBe(`skill:${run.id}:rev_1:context-applied`);
      expect(event.itemId).toBe(event.eventId);
      expect(event.source).toEqual({
        kind: 'run',
        id: run.id,
        eventId: event.eventId
      });
      expect(event.actor).toEqual({ type: 'service', id: 'native-prompt' });
      const payload = event.payload as Record<string, unknown>;
      expect(payload.title).toBe('载入技能');
      expect(payload.runId).toBe(run.id);
      expect(payload.sourceInputSeq).toBe(3);
      expect(payload.answeringInputSeq).toBe(7);
      expect(JSON.parse(payload.detail as string)).toMatchObject({
        skillId: 'sk_1',
        revisionId: 'rev_1',
        adoption: 'prompt_context'
      });
      // Crash-window replay: setup reruns on resume and fires onApplied
      // again — the deterministic event id collapses onto the stored row.
      await onApplied(
        snapshotLoadedSkills(
          fake.log.inputs[0]!.skills!.pinned,
          await fake.log.inputs[0]!.skills!.load()
        )
      );
      expect((await sessions.listEvents({ tenantId }, 'sess_adopt', {})).events).toHaveLength(1);
    });

    it('writes nothing for a pinned run without sessionContext — the honest early return', async () => {
      await routedPinnedRun({ sessions });
      await fake.log.inputs[0]!.skills!.onApplied!(
        snapshotLoadedSkills(
          fake.log.inputs[0]!.skills!.pinned,
          await fake.log.inputs[0]!.skills!.load()
        )
      );
      expect((await sessions.listEvents({ tenantId }, 'sess_adopt', {})).events).toHaveLength(0);
    });

    it('enriches the fact with metadata when the port answers and degrades honestly without it', async () => {
      await routedPinnedRun({
        runId: 'run_sk_meta',
        sessionContext: sessionContextOf(1),
        sessions,
        skillMetadata: {
          describe: async (_tenantId: string, skillIds: readonly string[]) =>
            new Map(
              skillIds.map((skillId) => [skillId, { name: '文档协作', description: '合写文档' }])
            )
        }
      });
      await fake.log.inputs[0]!.skills!.onApplied!(
        snapshotLoadedSkills(
          fake.log.inputs[0]!.skills!.pinned,
          await fake.log.inputs[0]!.skills!.load()
        )
      );
      const enriched = (await sessions.listEvents({ tenantId }, 'sess_adopt', {})).events[0]!;
      expect((enriched.payload as Record<string, unknown>).title).toBe('载入技能 文档协作');
      expect(
        JSON.parse((enriched.payload as Record<string, unknown>).detail as string)
      ).toMatchObject({ name: '文档协作', description: '合写文档' });

      await routedPinnedRun({
        runId: 'run_sk_bare',
        sessionContext: sessionContextOf(2),
        sessions
      });
      await fake.log.inputs[1]!.skills!.onApplied!(
        snapshotLoadedSkills(
          fake.log.inputs[1]!.skills!.pinned,
          await fake.log.inputs[1]!.skills!.load()
        )
      );
      const bare = (await sessions.listEvents({ tenantId }, 'sess_adopt', {})).events[1]!;
      expect((bare.payload as Record<string, unknown>).title).toBe('载入技能');
      const bareDetail = JSON.parse(
        (bare.payload as Record<string, unknown>).detail as string
      ) as Record<string, unknown>;
      expect(bareDetail.name).toBeUndefined();
      expect(bareDetail.description).toBeUndefined();
    });
  });
});
