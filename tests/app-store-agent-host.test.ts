import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ExecutionCommand } from '@keeco/contracts';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  AgentAuthoringService,
  NativeAgentBuildService,
  CandidateConfigurationService,
  AgentAdmissionService,
  AgentLifecycleService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { SkillService, openSqliteSkillStore, SkillPublicationService } from '@keeco/skills';
import {
  AgentRunService,
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  ExecutionBindingAuthority,
  buildExecutionBinding,
  isBindingIntact,
  invocationOf,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import {
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  createAgentRunSessionExecutionPort,
  createSessionAgentResolver,
  skillPublicationResolver,
  skillAuthorityOf,
  agentPinAuthorityOf,
  WorkflowAgentPinAuthority
} from '@keeco/execution-plane';
import {
  NativeAgentTools,
  defineNativeTargetToolDefinitions,
  nativeCurrentRunContext,
  type CapabilityPermissions
} from '@keeco/execution-plane';
import { AgentPublicationSource } from '@keeco/plugins/composition/bindings/agent.publication';
import { SkillPublicationSource } from '@keeco/plugins/composition/bindings/skill.publication';
import { SessionService, type SessionActorRef, openSqliteSessionStore } from '@keeco/session';
import { AgentInstallationHost } from '../packages/plugins/dist/modules/agents/installation-host.js';
import { localResourceInsights } from '../apps/api/src/plugin-resource-insights.js';
import { openSqliteModelCatalogStore } from '@keeco/model-gateway';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { localAdmissionRunPort, localSessionAdmission } from './helpers/local-stores.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(withSkill = false, skillsAvailable = true) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-host-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const store = await openSqliteAgentPlatformStore(db);
  const catalog = await openSqliteAppStoreCatalog(db);
  const installations = await openSqliteAppStoreInstallations(db);
  const service = new SkillService(await openSqliteSkillStore(db));
  const publications = new SkillPublicationService(
    service,
    await openSqliteSkillPublicationStore(db)
  );
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const target = { kind: 'local-device' as const, host: 'desktop' as const, hostId: newEntityId() };
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const proof = {
    kind: 'loopback' as const,
    channel: 'trusted-host' as const,
    verifiedAt: new Date().toISOString()
  };
  const principal = {
    kind: 'local-owner' as const,
    ownerId: owner.id,
    deviceId: target.hostId,
    scope,
    proof
  };
  const execution: ExecutionPrincipal = {
    ...scope,
    workspaceId: scope.tenantId,
    subject: { kind: 'user', id: scope.userId },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: {
      kind: 'local-owner',
      ownerId: owner.id,
      deviceId: target.hostId,
      proof
    }
  };
  const skillSource = new SkillPublicationSource(catalog, service, publications, {
    authorize: async () => true,
    owner: async (creation) => creation.creator
  });
  const source = new AgentPublicationSource(
    catalog,
    store,
    {
      authorize: async () => true,
      owner: async (creation) => creation.creator
    },
    skillSource
  );
  const author = new AgentAuthoringService(store);
  const { agent } = await author.createAgent(
    {
      tenantId: scope.tenantId,
      actor: scope.userId,
      name: 'Installed native Agent',
      spec: {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'installed-native', name: 'Installed native Agent' },
        instructions: { system: 'Help with the supplied report.' },
        executionRequirements: {
          deploymentTarget: 'platform',
          networkPolicy: 'isolated',
          sandboxProvider: ''
        },
        graph: { nodes: [], controlEdges: [] },
        triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
      }
    },
    principal
  );
  const skill = withSkill
    ? await service.createNativeFromInstruction(principal, {
        tenantId: scope.tenantId,
        actor: scope.userId,
        name: 'Exact review',
        instruction: 'Read the original supplied sections.'
      })
    : null;
  const skillPublication = skill
    ? await skillSource.publish({
        principal,
        owner,
        tenantId: scope.tenantId,
        revisionId: skill.latestRevisionId!,
        idempotencyKey: 'skill',
        visibility: 'owner'
      })
    : null;
  if (skill) {
    const pin = await publications.capture(scope.tenantId, skill.latestRevisionId!);
    const draft = (await store.getDraft(scope.tenantId, agent.id))!;
    await author.updateDraft({
      ...scope,
      agentId: agent.id,
      actor: scope.userId,
      expectedVersion: draft.version,
      spec: {
        ...draft.spec,
        instructions: { system: 'Use the exact review skill.' },
        dependencyRequirements: [
          { id: 'review', kind: 'skill', revisionDigest: pin.revisionDigest }
        ]
      }
    });
  }
  const configuration = new CandidateConfigurationService(store, {
    dependencies: skillPublicationResolver(publications, async () => true)
  });
  const lifecycle = new AgentLifecycleService(store);
  const publish = async () => {
    const draft = (await store.getDraft(scope.tenantId, agent.id))!;
    const built = await new NativeAgentBuildService(store, async () => true).build(scope, {
      agentId: agent.id,
      expectedDraftVersion: draft.version
    });
    const admitted = await new AgentAdmissionService(
      store,
      configuration,
      async () => true
    ).requestAdmission(scope, { agentId: agent.id, candidateId: built.candidate.id });
    expect(admitted.decision).toMatchObject({ outcome: 'approved' });
    const { release } = await lifecycle.publishRelease({
      tenantId: scope.tenantId,
      agentId: agent.id,
      revisionId: admitted.revision!.id,
      actor: scope.userId,
      channel: 'stable'
    });
    const published = await source.publish({
      principal,
      owner,
      release,
      visibility: 'owner',
      ...(skillPublication
        ? {
            dependencyBindings: [
              {
                dependencyId: 'review',
                itemId: skillPublication.item.id,
                versionId: skillPublication.version.id
              }
            ]
          }
        : {})
    });
    return { ...published, release };
  };
  let active = true,
    incarnation = newEntityId();
  const listeners = new Set<() => void>();
  const host = new AgentInstallationHost(
    catalog,
    installations,
    source,
    skillsAvailable ? skillSource : undefined,
    {
      owner,
      target,
      tenantId: scope.tenantId,
      authorize: async (p) =>
        p.subject.kind === 'user' &&
        p.subject.id === scope.userId &&
        !p.accountAuthentication &&
        !p.peerAccess,
      probe: async () => {
        if (!active) throw new Error('host_closed');
        return { service, incarnation };
      },
      withRuntime: (lifecycleScope, task) =>
        db.withLifecycleCommitGuard(
          {
            get active() {
              return active;
            },
            onDispose(callback) {
              listeners.add(callback);
              return () => {
                listeners.delete(callback);
              };
            }
          },
          () => db.withLifecycleCommitGuard(lifecycleScope, task)
        )
    }
  );
  cleanup.push(() => host.dispose());
  const first = await publish();
  const prepare = async (publication = first, installationId?: string | null) => {
    const input = {
      itemId: publication.item.id,
      versionId: publication.version.id,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: [],
      ...(installationId === undefined ? {} : { installationId })
    };
    await host.requireSupported(owner, input, target);
    const plan = await installations.createPlan(owner, input, target);
    const committed = await installations.commit(owner, plan.id, plan.id);
    await host.tick();
    expect(await installations.get(owner, committed.installation.id)).toMatchObject({
      realizationState: 'ready',
      admissionOpen: true
    });
    return committed.installation.id;
  };
  await db.query('CREATE TABLE test_agent_consumption(value TEXT NOT NULL)');
  return {
    db,
    store,
    catalog,
    installations,
    service,
    source,
    host,
    owner,
    target,
    scope,
    execution,
    agent,
    author,
    lifecycle,
    configuration,
    skill,
    skillPublication,
    first,
    publish,
    prepare,
    restart() {
      incarnation = newEntityId();
    },
    stop() {
      active = false;
      for (const listener of listeners) listener();
    }
  };
}

it('requires a skill provider only for installations that bind skills', async () => {
  const independent = await fixture(false, false);
  await independent.prepare();
  const dependent = await fixture(true, false);
  await expect(dependent.prepare()).rejects.toMatchObject({ code: 'app_store_host_unavailable' });
});

async function executionFixture() {
  const w = await fixture(true);
  const id = await w.prepare();
  const models = await openSqliteModelCatalogStore(w.db);
  const pins = new WorkflowAgentPinAuthority({
    store: w.store,
    models,
    installedAgents: agentPinAuthorityOf(w.lifecycle, w.configuration, null, undefined, w.host)
  });
  // Binding metadata only: no model adapter, invocation or scripted response exists here.
  const providerId = newEntityId();
  const authority = new ExecutionBindingAuthority({
    scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
    targets: [],
    services: null,
    plugins: null,
    account: {
      userById: async (userId) => (userId === w.scope.userId ? { status: 'active' } : null)
    },
    agents: pins,
    skills: skillAuthorityOf(w.service, {
      assertInstallation: w.host.assertSkillInstallation.bind(w.host),
      resolveInstallation: w.host.resolveSkillInstallation.bind(w.host)
    }),
    model: {
      defaultIdentifier: async () => 'binding-metadata/default',
      resolveAuthorized: async () => ({
        modelCatalogId: null,
        routeId: null,
        providerId,
        routeProtocol: 'openai.chat',
        upstreamModelId: 'metadata-only',
        providerBaseUrl: 'https://metadata.invalid/v1'
      })
    }
  });
  const request = {
    prompt: 'Validate immutable installation binding.',
    idempotencyKey: newEntityId()
  };
  const context = { principal: w.execution, agent: { agentId: w.agent.id, installationId: id } };
  const seal = async () => {
    const result = await authority.resolveForSubmission({
      submission: request,
      ...context,
      scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
      existing: null
    });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.message);
    return result.binding;
  };
  return { ...w, id, pins, authority, request, context, seal };
}

async function acceptedRunningFixture(tool = false, legacy = false) {
  const w = await executionFixture();
  const runs = await SqliteRunStore.open(w.db);
  await w.db.query(
    'CREATE TABLE IF NOT EXISTS session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  // Trusted ledger fixture: the probe tool only tests dispatch protection, not tool admission.
  const binding = buildExecutionBinding({
    ...(await w.seal()),
    ...(tool
      ? {
          tools: [
            {
              capability: 'test.binding.read',
              capabilityVersion: '1.0.0',
              plugin: null,
              operations: []
            }
          ]
        }
      : {})
  });
  const runId = newEntityId();
  await w.authority.withBindingCommitGuard(
    binding,
    () =>
      runs.submitRun({
        runId,
        taskId: newEntityId(),
        tenantId: w.scope.tenantId,
        workspaceId: w.execution.workspaceId,
        authority: 'isolated-binding',
        idempotencyKey: runId,
        idempotencyDigest: runId,
        prompt: 'Check dispatch authorization.',
        tools: binding.tools.map((entry) => entry.capability),
        budget: binding.budget,
        binding,
        principal: w.execution,
        history: null,
        executionKind: legacy ? 'legacy' : 'harness',
        approvalMode: 'full_access',
        now: new Date()
      }),
    { newAdmission: true }
  );
  const ledger = localRunLedger(w.db);
  if (legacy) {
    const queued = (await runs.getRun(runId))!;
    expect(
      await runs.advanceDriver(runId, queued.driverVersion, { status: 'running' }, new Date())
    ).not.toBeNull();
  } else {
    expect(
      (
        await ledger.claimQueuedRun({
          runId,
          runtimeSessionId: newEntityId(),
          tenantId: w.scope.tenantId,
          workspaceId: w.execution.workspaceId,
          conversationId: newEntityId(),
          publicationId: 'isolated',
          generationId: 'isolated',
          createdAt: new Date().toISOString()
        })
      ).claimed
    ).toBe(true);
  }
  const run = (await runs.getRun(runId))!;
  expect(run.status).toBe('running');
  const disable = async () => {
    const current = (await w.installations.get(w.owner, w.id))!;
    await w.installations.control(w.owner, w.id, {
      action: 'disable',
      expectedRevision: current.controlRevision,
      idempotencyKey: newEntityId()
    });
  };
  const update = async () => {
    const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
    await w.author.updateDraft({
      ...w.scope,
      agentId: w.agent.id,
      actor: w.scope.userId,
      expectedVersion: draft.version,
      spec: { ...draft.spec, instructions: { system: 'A later installation revision.' } }
    });
    await w.prepare(await w.publish(), w.id);
  };
  return { ...w, runs, run, disable, update };
}

it('reads an installed Agent from the sealed run ledger and previews its active uninstall references', async () => {
  const w = await acceptedRunningFixture();
  const installation = (await w.installations.get(w.owner, w.id))!;
  const insights = localResourceInsights({
    db: w.db,
    catalog: w.catalog,
    currentOwner: async () => ({ ownerId: w.owner.id, ...w.scope })
  });
  const usage = await insights.usage(installation, { limit: 1 });
  expect(usage).toMatchObject({ available: true, nextCursor: null });
  expect(usage.records).toHaveLength(1);
  expect(usage.records[0]).toMatchObject({
    runId: w.run.id,
    evidence: 'run-binding',
    versionId: w.run.binding!.agent!.storeInstallation!.versionId,
    investigation: { agentId: w.agent.id, initiator: { ownerId: w.owner.id } }
  });
  expect((await insights.usage(installation, { limit: 1, after: w.run.id })).records).toEqual([]);
  expect(await insights.uninstallImpact(installation)).toMatchObject({
    available: true,
    activeRunIds: [w.run.id],
    moreActiveRuns: false,
    effects: {
      newUses: 'denied',
      runningUses: 'next-use-revalidated',
      otherInstallations: 'retained'
    }
  });
  await expect(
    insights.usage({ ...installation, owner: { ...w.owner, id: newEntityId() } }, { limit: 30 })
  ).rejects.toMatchObject({ code: 'app_store_forbidden' });
  await w.db.query('UPDATE agent_runs SET binding=? WHERE id=?', [
    JSON.stringify({
      ...w.run.binding,
      agent: { ...w.run.binding!.agent, agentId: newEntityId() }
    }),
    w.run.id
  ]);
  await expect(insights.usage(installation, { limit: 30 })).rejects.toMatchObject({
    code: 'app_store_unavailable'
  });
});

it.each(['execute', 'invoke'] as const)(
  'protects the original target %s adapter with the accepted installation guard',
  async (lane) => {
    const w = await acceptedRunningFixture(true);
    let calls = 0;
    let revokeAfterEffect = false;
    let trigger!: () => void;
    const changed = new Promise<void>((resolve) => {
      trigger = resolve;
    }).then(w.disable);
    const consume = async () => {
      await w.db.query("INSERT INTO test_agent_consumption VALUES ('target')");
      calls++;
      if (revokeAfterEffect) {
        trigger();
        await changed;
      }
      return { calls };
    };
    const target = {
      id: 'isolated-target',
      kind: 'local-trusted' as const,
      trusted: true,
      canExecute: (id: string) => id === 'test.binding.read',
      describeCapability: (id: string) =>
        id === 'test.binding.read'
          ? {
              id,
              version: '1.0.0',
              sideEffect: 'idempotent' as const,
              inputSchema: { type: 'object' },
              run: async () => {
                throw new Error('Dispatch must use the original target owner');
              }
            }
          : null,
      async execute(command: ExecutionCommand) {
        if (lane === 'invoke') throw new Error('Native target must keep its original invokeTool');
        return {
          attemptId: command.attemptId,
          leaseGeneration: command.leaseGeneration,
          outcome: 'succeeded' as const,
          output: await consume(),
          effectReport: { sideEffect: 'idempotent' as const, completed: true }
        };
      },
      ...(lane === 'invoke' ? { invokeTool: consume } : {})
    };
    const base = {
      target,
      capabilityId: 'test.binding.read',
      runFor: async () => (await w.runs.getRun(w.run.id))!
    };
    const [missing] = defineNativeTargetToolDefinitions(base);
    const [guarded] = defineNativeTargetToolDefinitions({
      ...base,
      withBindingCommitGuard: w.authority.withBindingCommitGuard.bind(w.authority)
    });
    const context = {
      callId: newEntityId(),
      signal: new AbortController().signal,
      agent: { id: newEntityId() }
    } as unknown as Parameters<NonNullable<ToolDefinition['execute']>>[1];
    await expect(missing!.execute!({}, context)).rejects.toThrow(
      'installed_agent_commit_guard_unavailable'
    );
    expect(calls).toBe(0);
    expect(await guarded!.execute!({}, context)).toEqual({ calls: 1 });
    await w.update();
    expect(await guarded!.execute!({}, context)).toEqual({ calls: 2 });
    revokeAfterEffect = true;
    await expect(guarded!.execute!({}, context)).rejects.toMatchObject({
      code: 'EXTERNAL_UNKNOWN'
    });
    await expect(guarded!.execute!({}, context)).rejects.toThrow();
    expect(calls).toBe(3);
    expect((await w.db.query('SELECT * FROM test_agent_consumption')).rows).toHaveLength(3);
  }
);

it('rechecks the actual store installation at native model input validation without invoking a model', async () => {
  const w = await acceptedRunningFixture();
  const composer = new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ strategy: 'full' })
  );
  cleanup.push(async () => composer.release());
  const invocation = invocationOf(
    { run: w.run, call: { id: newEntityId() }, command: { capabilityId: 'model.generate' } },
    { id: newEntityId(), generation: w.run.leaseGeneration }
  );
  const request = { transcript: [{ role: 'user' as const, content: 'Original input' }], tools: [] };
  const missing = await nativeCurrentRunContext(w.runs, () => composer).project(
    invocation,
    request
  );
  await expect(missing.validate()).rejects.toThrow('installed_agent_commit_guard_unavailable');
  const projection = nativeCurrentRunContext(
    {
      getRun: (id) => w.runs.getRun(id),
      withBindingCommitGuard: w.authority.withBindingCommitGuard.bind(w.authority)
    },
    () => composer
  );
  const ready = await projection.project(invocation, request);
  await ready.validate();
  await w.update();
  await ready.validate();
  await w.disable();
  await expect(ready.validate()).rejects.toThrow();
  expect((await w.runs.getRun(w.run.id))?.binding).toEqual(w.run.binding);
});

it('guards native tool consumption with the real installation and refuses missing authority or current disable', async () => {
  const w = await acceptedRunningFixture(true);
  let consumed = 0;
  const options = {
    store: w.runs,
    coreToolIds: [],
    contributions: [
      {
        id: 'test.binding.read',
        description: 'Isolated dispatch receipt',
        schema: z.strictObject({}),
        sideEffect: 'none' as const,
        parallelRead: false,
        async run() {
          consumed++;
          return { consumed };
        }
      }
    ]
  };
  const missing = new NativeAgentTools(options);
  const target = new NativeAgentTools({
    ...options,
    withBindingCommitGuard: w.authority.withBindingCommitGuard.bind(w.authority)
  });
  cleanup.push(
    () => missing.close(),
    () => target.close()
  );
  await expect(missing.invokeTool('test.binding.read', {}, w.run)).rejects.toThrow(
    'installed_agent_commit_guard_unavailable'
  );
  expect(consumed).toBe(0);
  expect(await target.invokeTool('test.binding.read', {}, w.run)).toEqual({ consumed: 1 });
  await w.update();
  expect(await target.invokeTool('test.binding.read', {}, w.run)).toEqual({ consumed: 2 });
  await w.disable();
  await expect(target.invokeTool('test.binding.read', {}, w.run)).rejects.toThrow();
  expect(consumed).toBe(2);
});

it.each(['native', 'legacy'] as const)(
  'retains %s uncertainty when a completed external tool is followed by installation revocation',
  async (lane) => {
    const w = await acceptedRunningFixture(true, lane === 'legacy');
    const controller = new AbortController();
    let trigger!: () => void;
    const changed = new Promise<void>((resolve) => {
      trigger = resolve;
    }).then(w.disable);
    let effects = 0;
    const target = new NativeAgentTools({
      store: w.runs,
      coreToolIds: [],
      // Isolate assertCall's real first ledger read, including its post-tool CAS failure.
      // This adapter tests outcome preservation, not application permission decisions.
      permissions: {
        assertCall: async () => {
          await w.runs.getRun(w.run.id);
        }
      } as unknown as CapabilityPermissions,
      withBindingCommitGuard: w.authority.withBindingCommitGuard.bind(w.authority),
      contributions: [
        {
          id: 'test.binding.read',
          description: 'Isolated external outcome boundary',
          schema: z.strictObject({}),
          sideEffect: 'external-unknown',
          async run() {
            effects++;
            trigger();
            await changed;
            // An abort can fail the MCP response after the actual tool has finished.
            if (lane === 'legacy') controller.abort();
            return { sent: true };
          }
        }
      ]
    });
    cleanup.push(() => target.close());
    if (lane === 'native') {
      await expect(target.invokeTool('test.binding.read', {}, w.run)).rejects.toMatchObject({
        code: 'EXTERNAL_UNKNOWN'
      });
    } else {
      const callId = newEntityId();
      expect(
        (
          await w.runs.createCall({
            callId,
            runId: w.run.id,
            kind: 'tool',
            capabilityId: 'test.binding.read',
            capabilityVersion: '1.0.0',
            input: {},
            idempotencyKey: callId,
            sideEffect: 'external-unknown',
            deadlineAt: null,
            now: new Date()
          })
        ).outcome
      ).toBe('created');
      const claim = await w.runs.claimDispatch({
        workerId: 'isolated',
        leaseTtlMs: 30_000,
        now: new Date(),
        selectTarget: () => ({ id: target.id, kind: target.kind })
      });
      expect(claim).not.toBeNull();
      if (!claim) throw new Error('Original call not claimed');
      const receipt = await target.execute(
        {
          ...claim.command,
          input: { ...claim.command.input, invocation: invocationOf(claim, claim.attempt) }
        },
        { signal: controller.signal }
      );
      expect(receipt).toMatchObject({
        outcome: 'external-unknown',
        error: { code: 'EXTERNAL_UNKNOWN' },
        effectReport: { sideEffect: 'external-unknown', completed: false }
      });
      await w.runs.applyReceipt({ attemptId: claim.attempt.id, receipt, now: new Date() });
      expect((await w.runs.listCalls(w.run.id))[0]?.status).toBe('unknown');
    }
    expect(effects).toBe(1);
    await expect(target.invokeTool('test.binding.read', {}, w.run)).rejects.toThrow();
    expect(effects).toBe(1);
  }
);

it('rolls back native tool data when its installation is revoked in the same resource transaction', async () => {
  const w = await acceptedRunningFixture(true);
  const target = new NativeAgentTools({
    store: w.runs,
    coreToolIds: [],
    withBindingCommitGuard: w.authority.withBindingCommitGuard.bind(w.authority),
    contributions: [
      {
        id: 'test.binding.read',
        description: 'Isolated guarded write',
        schema: z.strictObject({}),
        sideEffect: 'idempotent',
        async run() {
          await w.db.transaction([
            { sql: "INSERT INTO test_agent_consumption VALUES ('late')" },
            {
              sql: "UPDATE plugin_resource_installations SET record_json=json_set(record_json,'$.admissionOpen',0) WHERE id=?",
              params: [w.id]
            }
          ]);
          return { written: true };
        }
      }
    ]
  });
  cleanup.push(() => target.close());
  await expect(target.invokeTool('test.binding.read', {}, w.run)).rejects.toMatchObject({
    code: 'sqlite_compare_and_swap_failed'
  });
  expect((await w.db.query('SELECT * FROM test_agent_consumption')).rows).toEqual([]);
  expect((await w.installations.get(w.owner, w.id))?.admissionOpen).toBe(true);
});

it('seals the actual Agent instance and same-graph Skills, retains old instructions after update, and refuses tampered store pins', async () => {
  const w = await executionFixture();
  const binding = await w.seal();
  expect(binding.agent?.storeInstallation).toMatchObject({
    itemId: w.first.item.id,
    versionId: w.first.version.id,
    artifactDigest: w.first.version.artifactDigest
  });
  expect(binding.skills[0]?.storeInstallation).toMatchObject({
    installationId: w.id,
    installationRevisionId: binding.agent!.storeInstallation!.installationRevisionId
  });
  expect(isBindingIntact(binding)).toBe(true);
  await expect(
    w.pins.resolveInstalledRelease({
      tenantId: w.scope.tenantId,
      agentId: w.agent.id,
      installationId: w.id
    })
  ).rejects.toThrow();
  await expect(
    agentPinAuthorityOf(w.lifecycle, w.configuration).resolveInstalledRelease({
      tenantId: w.scope.tenantId,
      agentId: w.agent.id,
      installationId: w.id,
      principal: w.execution,
      pinned: binding.agent!
    })
  ).rejects.toThrow();
  const before = await w.authority.instructionsFor(binding);
  expect(before).toMatchObject({ ok: true });
  const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
  await w.author.updateDraft({
    ...w.scope,
    agentId: w.agent.id,
    actor: w.scope.userId,
    expectedVersion: draft.version,
    spec: { ...draft.spec, instructions: { system: 'New tasks use this later release.' } }
  });
  const next = await w.publish();
  await w.prepare(next, w.id);
  const fresh = await w.seal();
  expect(fresh.agent?.releaseId).toBe(next.release.id);
  expect(await w.authority.instructionsFor(binding)).toEqual(before);
  expect(
    await w.authority.instructionsFor(buildExecutionBinding({ ...binding, skills: [] }))
  ).toMatchObject({ ok: false, reason: 'agent_pin_drift' });
  const origin = binding.agent!.storeInstallation!;
  const tampered = {
    ...binding,
    agent: { ...binding.agent!, storeInstallation: { ...origin, versionId: next.version.id } }
  };
  expect(isBindingIntact(tampered)).toBe(false);
  const resigned = buildExecutionBinding(tampered);
  expect(await w.authority.instructionsFor(resigned)).toMatchObject({ ok: false });
  expect(() =>
    buildExecutionBinding({
      ...binding,
      agent: {
        ...binding.agent!,
        storeInstallation: { ...origin, installationRevisionId: 'not-an-entity' }
      }
    })
  ).toThrow();
  const current = (await w.installations.get(w.owner, w.id))!;
  await w.installations.control(w.owner, w.id, {
    action: 'disable',
    expectedRevision: current.controlRevision,
    idempotencyKey: 'disable-bound'
  });
  expect(await w.authority.instructionsFor(binding)).toMatchObject({ ok: false });
  expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
});

it.each([false, true])(
  'retains the same Agent pin through the original Run INSERT, late revoke=%s',
  async (revoke) => {
    const w = await executionFixture();
    const runs = await SqliteRunStore.open(w.db);
    await w.db.query(
      'CREATE TABLE IF NOT EXISTS session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
    );
    const service = new AgentRunService({
      store: runs,
      targets: [],
      resolver: w.authority,
      revalidator: w.authority,
      scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
      authority: 'isolated-binding'
    });
    let trigger!: () => void;
    const changed = new Promise<void>((resolve) => {
      trigger = resolve;
    }).then(async () => {
      if (revoke)
        await w.lifecycle.revokeRelease({
          tenantId: w.scope.tenantId,
          releaseId: w.first.release.id,
          actor: w.scope.userId,
          reasonCode: 'before-run-insert'
        });
    });
    const original = runs.submitRun.bind(runs);
    runs.submitRun = async (input) => {
      trigger();
      await changed;
      return original(input);
    };
    if (revoke) await expect(service.submit(w.request, w.context)).rejects.toThrow();
    else expect(await service.submit(w.request, w.context)).toMatchObject({ outcome: 'created' });
    expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(revoke ? 0 : 1);
    expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
  }
);

it('refuses account-session provenance on a local-owner Agent binding without creating a Run', async () => {
  const w = await executionFixture();
  const runs = await SqliteRunStore.open(w.db);
  await w.db.query(
    'CREATE TABLE IF NOT EXISTS session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const service = new AgentRunService({
    store: runs,
    targets: [],
    resolver: w.authority,
    revalidator: w.authority,
    scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
    authority: 'isolated-binding'
  });
  const context = { ...w.context, principal: { ...w.execution, source: 'http-session' as const } };
  expect(await service.submit(w.request, context)).toMatchObject({
    outcome: 'refused',
    reason: 'missing_service',
    message: expect.stringContaining('invalid local owner authentication provenance')
  });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(0);
});

it('does not treat a saved preflight binding as proof of an accepted Run', async () => {
  const w = await executionFixture();
  const preflight = await w.seal();
  const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
  await w.author.updateDraft({
    ...w.scope,
    agentId: w.agent.id,
    actor: w.scope.userId,
    expectedVersion: draft.version,
    spec: { ...draft.spec, instructions: { system: 'Changed before acceptance.' } }
  });
  await w.prepare(await w.publish(), w.id);
  const runs = await SqliteRunStore.open(w.db);
  await w.db.query(
    'CREATE TABLE IF NOT EXISTS session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const service = new AgentRunService({
    store: runs,
    targets: [],
    resolver: w.authority,
    revalidator: w.authority,
    scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
    authority: 'isolated-binding'
  });
  await expect(
    service.submit(w.request, { ...w.context, existingBinding: preflight })
  ).rejects.toMatchObject({ code: 'app_store_operation_stale' });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toEqual([]);
});

it('refuses a newly resolved stale admission while preserving an already recorded Run across update', async () => {
  const w = await executionFixture();
  const runs = await SqliteRunStore.open(w.db);
  await w.db.query(
    'CREATE TABLE IF NOT EXISTS session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
  );
  const options = {
    store: runs,
    targets: [],
    resolver: w.authority,
    revalidator: w.authority,
    scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
    authority: 'isolated-binding'
  };
  const first = await new AgentRunService(options).submit(w.request, w.context);
  expect(first.outcome).toBe('created');
  if (first.outcome !== 'created' || !first.run.binding) throw new Error('Original Run missing');
  const original = w.authority.resolveForSubmission.bind(w.authority);
  const moving = new AgentRunService({
    ...options,
    resolver: {
      withBindingCommitGuard: w.authority.withBindingCommitGuard.bind(w.authority),
      async resolveForSubmission(input) {
        const result = await original(input);
        if (result.ok) {
          const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
          await w.author.updateDraft({
            ...w.scope,
            agentId: w.agent.id,
            actor: w.scope.userId,
            expectedVersion: draft.version,
            spec: {
              ...draft.spec,
              instructions: { system: 'Updated before the new Run was admitted.' }
            }
          });
          await w.prepare(await w.publish(), w.id);
        }
        return result;
      }
    }
  });
  await expect(
    moving.submit({ ...w.request, idempotencyKey: newEntityId() }, w.context)
  ).rejects.toMatchObject({ code: 'app_store_operation_stale' });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(1);
  const continued = await new AgentRunService(options).submit(
    { ...w.request, idempotencyKey: newEntityId() },
    { ...w.context, existingBinding: first.run.binding }
  );
  expect(continued.outcome).toBe('created');
  if (continued.outcome !== 'created') throw new Error('Original fixed binding refused');
  expect(continued.run.binding?.agent).toEqual(first.run.binding.agent);
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(2);
  expect(
    await runs.findAcceptedBinding(
      { tenantId: newEntityId(), workspaceId: w.execution.workspaceId },
      first.run.binding
    )
  ).toBeNull();
  await w.db.query('CREATE TABLE test_original_binding(run_id TEXT NOT NULL)');
  await w.db.query('INSERT INTO test_original_binding VALUES (?),(?)', [
    first.run.id,
    continued.run.id
  ]);
  await w.db.query(
    'CREATE TRIGGER invalidate_binding_proof AFTER INSERT ON agent_runs BEGIN UPDATE agent_runs SET binding=NULL WHERE id IN (SELECT run_id FROM test_original_binding); END'
  );
  await expect(
    new AgentRunService(options).submit(
      { ...w.request, idempotencyKey: newEntityId() },
      { ...w.context, existingBinding: first.run.binding }
    )
  ).rejects.toMatchObject({ code: 'engine_expectation_failed' });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(2);
  expect((await runs.getRun(first.run.id))?.binding).toEqual(first.run.binding);
  await w.db.query('DROP TRIGGER invalidate_binding_proof');
  const unguarded = new AgentRunService({
    ...options,
    resolver: { resolveForSubmission: original }
  });
  expect(
    await unguarded.submit({ ...w.request, idempotencyKey: newEntityId() }, w.context)
  ).toMatchObject({ outcome: 'refused', reason: 'missing_service' });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(2);
});

it.each([false, true])(
  'prepares actual Agent and Skill sources without a second installation authority (%s)',
  async (withSkill) => {
    const w = await fixture(withSkill);
    const id = await w.prepare();
    await w.host.consumeInstallation(w.execution, id, async (value) => {
      expect(value.agent.release.id).toBe(w.first.release.id);
      expect(value.skills).toHaveLength(withSkill ? 1 : 0);
      if (withSkill)
        expect(value.skills[0]).toMatchObject({
          skillId: w.skill!.id,
          storeInstallation: { installationId: id, installationRevisionId: value.revision.id }
        });
      await w.db.query("INSERT INTO test_agent_consumption VALUES ('accepted')");
    });
    expect((await w.db.query('SELECT * FROM test_agent_consumption')).rows).toHaveLength(1);
    expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
    await expect(
      w.host.consumeInstallation(
        {
          ...w.execution,
          localOwnerAuthentication: {
            ...w.execution.localOwnerAuthentication!,
            ownerId: newEntityId()
          }
        },
        id,
        async () => null
      )
    ).rejects.toMatchObject({ code: 'app_store_forbidden' });
  }
);

it('retains exact same-instance revisions after update and withdrawal, re-prepares on restart, and refuses current disable', async () => {
  const w = await fixture(true);
  const id = await w.prepare();
  const original = (await w.installations.get(w.owner, id))!.effectiveRevisionId!;
  const other = await w.prepare(w.first, null);
  const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
  await w.author.updateDraft({
    ...w.scope,
    agentId: w.agent.id,
    actor: w.scope.userId,
    expectedVersion: draft.version,
    spec: { ...draft.spec, instructions: { system: 'A later release.' } }
  });
  const next = await w.publish();
  await w.prepare(next, id);
  await w.catalog.withdraw(w.owner, next.item.id, next.item.head.revision);
  expect(
    await w.host.consumeInstallation(
      w.execution,
      id,
      async (value) => value.agent.release.id,
      original
    )
  ).toBe(w.first.release.id);
  expect(
    await w.host.consumeInstallation(w.execution, id, async (value) => value.agent.release.id)
  ).toBe(next.release.id);
  await expect(
    w.host.consumeInstallation(w.execution, other, async () => null, original)
  ).rejects.toThrow();
  w.restart();
  await expect(
    w.host.consumeInstallation(w.execution, id, async () => null, original)
  ).rejects.toThrow();
  await w.host.tick();
  expect(
    await w.host.consumeInstallation(
      w.execution,
      id,
      async (value) => value.agent.release.id,
      original
    )
  ).toBe(w.first.release.id);
  const current = (await w.installations.get(w.owner, id))!;
  await w.installations.control(w.owner, id, {
    action: 'disable',
    expectedRevision: current.controlRevision,
    idempotencyKey: 'disable'
  });
  await expect(
    w.host.consumeInstallation(w.execution, id, async () => null, original)
  ).rejects.toThrow();
  await w.host.tick();
  expect((await w.installations.get(w.owner, id))?.realizationState).toBe('disabled');
  expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
});

it('does not claim an independent Skill installation while preparing an Agent that requires it', async () => {
  const w = await fixture(true);
  const skill = w.skillPublication!;
  const plan = await w.installations.createPlan(
    w.owner,
    {
      itemId: skill.item.id,
      versionId: skill.version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    },
    w.target
  );
  const independent = await w.installations.commit(w.owner, plan.id, plan.id);
  await w.prepare();
  expect(await w.installations.getOperation(w.owner, independent.operation.id)).toMatchObject({
    phase: 'pending',
    attempt: 0
  });
});

it.each(['agent', 'skill', 'host'] as const)(
  'does not acknowledge preparation after a late %s revocation',
  async (change) => {
    const w = await fixture(true);
    const plan = await w.installations.createPlan(
      w.owner,
      {
        itemId: w.first.item.id,
        versionId: w.first.version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      },
      w.target
    );
    const committed = await w.installations.commit(w.owner, plan.id, plan.id);
    let trigger!: () => void;
    const changed = new Promise<void>((resolve) => {
      trigger = resolve;
    }).then(async () => {
      if (change === 'agent')
        await w.lifecycle.revokeRelease({
          tenantId: w.scope.tenantId,
          releaseId: w.first.release.id,
          actor: w.scope.userId,
          reasonCode: 'preparation-revoked'
        });
      else if (change === 'skill')
        await w.service.revokeRevision({
          tenantId: w.scope.tenantId,
          revisionId: w.skill!.latestRevisionId!,
          actor: w.scope.userId,
          reasonCode: 'preparation-revoked'
        });
      else w.stop();
    });
    const complete = w.installations.completePreparation.bind(w.installations);
    w.installations.completePreparation = async (...args) => {
      trigger();
      await changed;
      return complete(...args);
    };
    try {
      await w.host.tick();
    } finally {
      w.installations.completePreparation = complete;
    }
    expect(await w.installations.get(w.owner, committed.installation.id)).toMatchObject({
      realizationState: 'failed',
      effectiveRevisionId: null,
      admissionOpen: false
    });
    expect(
      (
        await w.db.query('SELECT * FROM plugin_resource_install_receipts WHERE operation_id=?', [
          committed.operation.id
        ])
      ).rows
    ).toEqual([]);
    expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
  }
);

it.each(['agent', 'installation', 'version', 'host', 'skill', 'adapter-dispose'] as const)(
  'refuses a late %s change and commits no stale consumer receipt',
  async (change) => {
    const w = await fixture(change === 'skill');
    const id = await w.prepare();
    let trigger!: () => void;
    const changed = new Promise<void>((resolve) => {
      trigger = resolve;
    }).then(async () => {
      if (change === 'agent')
        await w.lifecycle.revokeRelease({
          tenantId: w.scope.tenantId,
          releaseId: w.first.release.id,
          actor: w.scope.userId,
          reasonCode: 'late-revocation'
        });
      else if (change === 'installation') {
        const current = (await w.installations.get(w.owner, id))!;
        await w.installations.control(w.owner, id, {
          action: 'disable',
          expectedRevision: current.controlRevision,
          idempotencyKey: 'late-disable'
        });
      } else if (change === 'version')
        await w.catalog.revokeVersion(
          w.owner,
          w.first.item.id,
          w.first.version.id,
          w.first.item.head.revision
        );
      else if (change === 'skill')
        await w.service.revokeRevision({
          tenantId: w.scope.tenantId,
          revisionId: w.skill!.latestRevisionId!,
          reasonCode: 'late-revocation',
          actor: w.scope.userId
        });
      else if (change === 'adapter-dispose') await w.host.dispose();
      else w.stop();
    });
    await expect(
      w.host.consumeInstallation(w.execution, id, async () => {
        trigger();
        await changed;
        await w.db.query("INSERT INTO test_agent_consumption VALUES ('stale')");
      })
    ).rejects.toThrow();
    expect((await w.db.query('SELECT * FROM test_agent_consumption')).rows).toEqual([]);
  }
);

it.each(['agent', 'skill', 'installation', 'version'] as const)(
  'rolls back a same-transaction %s change and its consumer receipt',
  async (change) => {
    const w = await fixture(true);
    const id = await w.prepare();
    const statement =
      change === 'agent'
        ? {
            sql: 'UPDATE agent_publication_revisions SET revision=revision+1 WHERE tenant_id=?',
            params: [w.scope.tenantId]
          }
        : change === 'skill'
          ? {
              sql: 'UPDATE skill_owner_state SET revision=revision+1 WHERE tenant_id=?',
              params: [w.scope.tenantId]
            }
          : change === 'installation'
            ? {
                sql: "UPDATE plugin_resource_installations SET record_json=json_set(record_json,'$.admissionOpen',0) WHERE id=?",
                params: [id]
              }
            : {
                sql: "UPDATE plugin_resource_versions SET revoked_at='2026-11-02T00:00:00Z' WHERE id=?",
                params: [w.first.version.id]
              };
    await expect(
      w.host.consumeInstallation(w.execution, id, () =>
        w.db.transaction([
          { sql: "INSERT INTO test_agent_consumption VALUES ('stale')" },
          statement
        ])
      )
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    expect((await w.db.query('SELECT * FROM test_agent_consumption')).rows).toEqual([]);
    expect(
      await w.host.consumeInstallation(w.execution, id, async (value) => value.agent.release.id)
    ).toBe(w.first.release.id);
  }
);

it('refuses a stale in-memory result and still completes uninstall after source and host stop', async () => {
  const w = await fixture(true);
  const id = await w.prepare();
  let trigger!: () => void;
  const changed = new Promise<void>((resolve) => {
    trigger = resolve;
  }).then(() =>
    w.lifecycle.revokeRelease({
      tenantId: w.scope.tenantId,
      releaseId: w.first.release.id,
      actor: w.scope.userId,
      reasonCode: 'revoked'
    })
  );
  await expect(
    w.host.consumeInstallation(w.execution, id, async (value) => {
      trigger();
      await changed;
      return value.agent.canonicalSpec;
    })
  ).rejects.toThrow();
  w.stop();
  const current = (await w.installations.get(w.owner, id))!;
  await w.installations.control(w.owner, id, {
    action: 'uninstall',
    expectedRevision: current.controlRevision,
    idempotencyKey: 'remove'
  });
  await w.host.tick();
  expect(await w.installations.get(w.owner, id)).toMatchObject({
    realizationState: 'uninstalled',
    effectiveRevisionId: null,
    admissionOpen: false
  });
  expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
});

it('resolves the explicitly selected real store instance without guessing or writing legacy installations', async () => {
  const w = await executionFixture();
  const second = await w.prepare(w.first, null);
  expect(second).not.toBe(w.id);
  const resolve = createSessionAgentResolver(w.lifecycle, w.pins);
  for (const installationId of [w.id, second]) {
    const reference = await resolve(w.scope.tenantId, w.agent.id, {
      installationId,
      principal: w.execution
    });
    expect(reference).toMatchObject({
      agentId: w.agent.id,
      installationId,
      expected: { releaseId: w.first.release.id }
    });
  }
  await expect(
    createSessionAgentResolver(w.lifecycle)(w.scope.tenantId, w.agent.id, {
      installationId: second,
      principal: w.execution
    })
  ).rejects.toThrow('agent_selection_unavailable');
  await expect(
    resolve(newEntityId(), w.agent.id, { installationId: second, principal: w.execution })
  ).rejects.toThrow('agent_selection_unavailable');
  await expect(
    resolve(w.scope.tenantId, newEntityId(), { installationId: second, principal: w.execution })
  ).rejects.toThrow();
  await expect(
    resolve(w.scope.tenantId, w.agent.id, {
      installationId: second,
      principal: {
        ...w.execution,
        localOwnerAuthentication: {
          ...w.execution.localOwnerAuthentication!,
          ownerId: newEntityId()
        }
      }
    })
  ).rejects.toThrow();
  const current = (await w.installations.get(w.owner, second))!;
  await w.installations.control(w.owner, second, {
    action: 'disable',
    expectedRevision: current.controlRevision,
    idempotencyKey: newEntityId()
  });
  await expect(
    resolve(w.scope.tenantId, w.agent.id, { installationId: second, principal: w.execution })
  ).rejects.toThrow();
  expect(
    await resolve(w.scope.tenantId, w.agent.id, { installationId: w.id, principal: w.execution })
  ).toMatchObject({ installationId: w.id });
  expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
});

it('carries the selected store instance through actual Session admission and Run persistence after service reconstruction', async () => {
  const w = await executionFixture();
  const selected = await w.prepare(w.first, null);
  const runs = await SqliteRunStore.open(w.db, {
    sessions: new PgMirroringSessionLedgerQueries(w.db)
  });
  const sessions = await openSqliteSessionStore(w.db);
  const admission = localSessionAdmission(w.db, localAdmissionRunPort(w.db));
  const runService = new AgentRunService({
    store: runs,
    targets: [],
    resolver: w.authority,
    revalidator: w.authority,
    scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
    authority: 'isolated-binding'
  });
  const execution = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs: runService,
    runStore: runs,
    workspaceId: w.execution.workspaceId,
    nativeTools: [],
    resolveAgent: createSessionAgentResolver(w.lifecycle, w.pins),
    session: { store: sessions, admission }
  });
  const actor: SessionActorRef = {
    type: 'human',
    id: w.scope.userId,
    authorityCeiling: {
      tenantId: w.scope.tenantId,
      workspaceId: w.execution.workspaceId,
      localOwnerAuthentication: w.execution.localOwnerAuthentication
    }
  };
  const scope = { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId };
  const submit = async (
    service: SessionService,
    installationId: string,
    installationRevisionId?: string
  ) => {
    const draft = await service.createDraft(scope.tenantId, actor);
    return service.submit(scope, actor, {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: 'Persist selected installation',
      agentId: w.agent.id,
      agentInstallationId: installationId,
      ...(installationRevisionId ? { agentInstallationRevisionId: installationRevisionId } : {})
    });
  };
  const service = new SessionService({ store: sessions, admission, execution });
  const accepted = await submit(service, selected);
  expect(accepted).toMatchObject({ ok: true });
  if (!accepted.ok) throw new Error('Session submission failed');
  const session = (await sessions.getSession(scope, accepted.sessionId))!;
  expect(
    session.mainRunId,
    JSON.stringify(await sessions.listEvents(scope, accepted.sessionId, {}))
  ).toBeTruthy();
  const original = (await runs.getRun(session.mainRunId!))!;
  expect(original.binding?.agent).toMatchObject({
    agentId: w.agent.id,
    installationId: selected,
    storeInstallation: { itemId: w.first.item.id }
  });
  const selectedRevision = original.binding!.agent!.storeInstallation!.installationRevisionId;
  const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
  await w.author.updateDraft({
    ...w.scope,
    agentId: w.agent.id,
    actor: w.scope.userId,
    expectedVersion: draft.version,
    spec: { ...draft.spec, instructions: { system: 'New installed revision.' } }
  });
  const next = await w.publish();
  await w.prepare(next, selected);
  const fixed = await submit(service, selected, selectedRevision);
  expect(fixed).toMatchObject({ ok: true });
  if (!fixed.ok) throw new Error('Fixed submission failed');
  const fixedSession = (await sessions.getSession(scope, fixed.sessionId))!;
  expect(
    (await runs.getRun(fixedSession.mainRunId!))!.binding!.agent!.storeInstallation!
      .installationRevisionId
  ).toBe(selectedRevision);
  const followPlan = await w.installations.createPlan(
    w.owner,
    {
      installationId: selected,
      itemId: next.item.id,
      versionId: next.version.id,
      host: 'desktop',
      versionPolicy: 'follow-installed',
      configuration: []
    },
    w.target
  );
  await w.installations.commit(w.owner, followPlan.id, followPlan.id);
  await w.host.tick();
  await expect(submit(service, selected, selectedRevision)).resolves.toMatchObject({
    ok: false
  });
  const followed = await submit(service, selected);
  expect(followed).toMatchObject({ ok: true });
  if (!followed.ok) throw new Error('Following submission failed');
  const followedSession = (await sessions.getSession(scope, followed.sessionId))!;
  expect((await runs.getRun(followedSession.mainRunId!))!.binding!.agent!.releaseId).toBe(
    next.release.id
  );
  await expect(submit(service, w.id, selectedRevision)).resolves.toMatchObject({ ok: false });
  const before = (await w.db.query('SELECT id FROM agent_runs')).rows.length;
  const restoredStore = await openSqliteSessionStore(w.db);
  const restarted = new SessionService({ store: restoredStore, admission, execution });
  const current = (await w.installations.get(w.owner, selected))!;
  await w.installations.control(w.owner, selected, {
    action: 'disable',
    expectedRevision: current.controlRevision,
    idempotencyKey: newEntityId()
  });
  expect(await submit(restarted, selected)).toMatchObject({ ok: false });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(before);
  expect(await submit(restarted, w.id)).toMatchObject({ ok: true });
  expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(before + 1);
  expect((await runs.getRun(original.id))?.binding).toEqual(original.binding);
  expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
});

it('commissions one signed statement through the native named Agent, and stops queued and pending work after a correction', async () => {
  const w = await executionFixture();
  const ledger = await SqliteRunStore.open(w.db, {
    sessions: new PgMirroringSessionLedgerQueries(w.db)
  });
  const store = await openSqliteSessionStore(w.db);
  const admission = localSessionAdmission(w.db, localAdmissionRunPort(w.db));
  const scope = { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId };
  const actor: SessionActorRef = {
    type: 'human',
    id: w.scope.userId,
    authorityCeiling: { ...scope, localOwnerAuthentication: w.execution.localOwnerAuthentication }
  };
  const runs = new AgentRunService({
    store: ledger,
    targets: [],
    resolver: w.authority,
    revalidator: w.authority,
    scope,
    authority: 'isolated-commission'
  });
  const execution = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    runStore: ledger,
    workspaceId: scope.workspaceId,
    nativeTools: [],
    resolveAgent: createSessionAgentResolver(w.lifecycle, w.pins),
    messages: new SessionModelMessages(
      new SqlSessionMessageEvidenceSource(sqliteEngine(w.db)),
      localRunLedger(w.db),
      store
    ),
    session: { store, admission }
  });
  const sessions = new SessionService({ store, admission, execution });
  const shared = await store.createSession({
    ...scope,
    sessionId: newEntityId(),
    ownerType: 'human',
    ownerId: actor.id,
    title: '共同核对',
    now: new Date()
  });
  const sessionId = shared.id;
  const submit = async (
    body: Omit<Parameters<typeof sessions.submit>[2], 'sessionId' | 'submissionToken'>
  ) => {
    const { submissionToken } = await sessions.createDraft(scope.tenantId, actor);
    return sessions.submit(scope, actor, { ...body, sessionId, submissionToken });
  };
  await submit({ kind: 'context', text: '另一件事的会话内容不应进入本次核验。' });
  const note = await submit({
    kind: 'context',
    discussionPolicyRevision: shared.policyRevision,
    text: '收据有签收日期吗？'
  });
  if (!note.ok) throw Error(note.message);
  const command = {
    kind: 'advance' as const,
    discussionPolicyRevision: shared.policyRevision,
    discussionReference: { kind: 'review' as const, inputId: note.inputId },
    agentId: w.agent.id,
    agentInstallationId: w.id,
    executionOptions: { taskMode: 'ask' as const, approvalMode: 'always_ask' as const },
    text: '请指出现有材料还能证明什么。'
  };
  expect(await submit({ ...command, agentId: undefined })).toMatchObject({
    ok: false,
    code: 'invalid_discussion_review'
  });
  expect(
    await submit({ ...command, discussionPolicyRevision: shared.policyRevision + 1 })
  ).toMatchObject({ ok: false, code: 'discussion_audience_changed' });
  const accepted = await submit(command);
  if (!accepted.ok) throw Error(JSON.stringify(accepted));
  const current = await store.getSession(scope, sessionId);
  expect(
    current?.mainRunId,
    JSON.stringify(await store.listEvents(scope, sessionId, {}))
  ).toBeTruthy();
  const run = (await ledger.getRun(current!.mainRunId!))!;
  expect(run.input.prompt).toBe(command.text);
  expect(run.binding?.agent?.agentId).toBe(w.agent.id);
  expect(run.input.sessionContext).toMatchObject({
    discussionReview: { requestId: accepted.inputId, inputId: note.inputId },
    sourceInputSeq: note.inputSeq,
    answeringInputSeq: accepted.inputSeq,
    sections: [
      {
        inputId: note.inputId,
        role: 'notice',
        text: JSON.stringify({ memberStatement: '收据有签收日期吗？', authorId: actor.id })
      }
    ]
  });
  expect(await ledger.revalidateSessionRun(run.id)).toEqual({ ok: true });
  // Inject a recoverable terminal failure at the ledger, without a model adapter.
  await w.db.query("UPDATE agent_runs SET status='failed' WHERE id=?", [run.id]);
  const retried = await submit({ kind: 'advance', retryRunId: run.id, text: '按原委托重新核对。' });
  if (!retried.ok) throw Error(JSON.stringify(retried));
  const retryId = (await store.getSession(scope, sessionId))!.mainRunId!;
  expect(retryId).not.toBe(run.id);
  const retryRun = (await ledger.getRun(retryId))!;
  expect(retryRun.input.sessionContext?.discussionReview).toEqual({
    inputId: note.inputId,
    requestId: retried.inputId,
    originalRequestId: accepted.inputId
  });
  expect(retryRun.input.sessionContext?.sections.map((section) => section.text)).toEqual([
    JSON.stringify({ memberStatement: '收据有签收日期吗？', authorId: actor.id }),
    JSON.stringify({ originalReviewRequest: command.text })
  ]);
  expect(await ledger.revalidateSessionRun(retryId)).toEqual({ ok: true });
  const queued = await submit({ ...command, kind: 'queue' });
  expect(queued).toMatchObject({ ok: true, disposition: 'queued' });
  if (!queued.ok) throw Error(queued.message);
  const pending = (await admission.getInput(scope, sessionId, queued.inputId))!;
  const queuedActor = { ...actor, authorityCeiling: pending.authorityCeiling };
  expect(
    await submit({
      kind: 'context',
      discussionPolicyRevision: shared.policyRevision,
      discussionReference: { kind: 'correction', inputId: note.inputId },
      text: '原收据已撤回，请改用新版。'
    })
  ).toMatchObject({ ok: true });
  expect(await ledger.revalidateSessionRun(run.id)).toMatchObject({
    ok: false,
    reason: 'discussion_reference_changed'
  });
  expect(
    await execution.submitRun({
      sessionId,
      inputId: queued.inputId,
      kind: 'queue',
      actor: queuedActor,
      idempotencyKey: 'session-input:' + queued.inputId,
      prompt: command.text,
      runRole: 'continuation',
      stopEpoch: 0
    })
  ).toEqual({
    outcome: 'refused',
    reason: 'discussion_reference_changed'
  });
  expect(await ledger.revalidateSessionRun(retryId)).toMatchObject({
    ok: false,
    reason: 'discussion_reference_changed'
  });
  expect(await submit(command)).toMatchObject({ ok: false, code: 'discussion_reference_changed' });
  expect(
    (await w.db.query('SELECT id FROM agent_runs WHERE session_id=?', [sessionId])).rows
  ).toHaveLength(2);
  // The source can change after context assembly but before the Run INSERT.
  const other = await store.createSession({
    ...scope,
    sessionId: newEntityId(),
    ownerType: 'human',
    ownerId: actor.id,
    title: '另一份原件',
    now: new Date()
  });
  const send = async (
    body: Omit<Parameters<typeof sessions.submit>[2], 'submissionToken' | 'sessionId'>
  ) =>
    sessions.submit(scope, actor, {
      ...body,
      sessionId: other.id,
      submissionToken: (await sessions.createDraft(scope.tenantId, actor)).submissionToken
    });
  const original = await send({
    kind: 'context',
    text: '请复核第二份收件凭据。',
    discussionPolicyRevision: other.policyRevision
  });
  if (!original.ok) throw Error(original.message);
  const read = admission.readDiscussionReview.bind(admission);
  const changed = vi
    .spyOn(admission, 'readDiscussionReview')
    .mockImplementationOnce(async (...args) => {
      const snapshot = await read(...args);
      expect(snapshot).toBeTruthy();
      expect(
        await send({
          kind: 'context',
          text: '原件在核对期间已更正。',
          discussionPolicyRevision: other.policyRevision,
          discussionReference: { inputId: original.inputId, kind: 'correction' }
        })
      ).toMatchObject({ ok: true });
      return snapshot;
    });
  try {
    const result = await send({
      ...command,
      discussionReference: { kind: 'review', inputId: original.inputId }
    });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw Error(result.message);
    expect((await admission.getInput(scope, other.id, result.inputId))?.status).toBe('rejected');
    expect(
      (await w.db.query('SELECT id FROM agent_runs WHERE session_id=?', [other.id])).rows
    ).toHaveLength(0);
  } finally {
    changed.mockRestore();
  }
});
it('resolves exact Agent selection references with SQLite writes forbidden', async () => {
  const w = await fixture(true);
  const first = await w.prepare(),
    second = await w.prepare(w.first, null);
  await w.db.query('PRAGMA query_only=ON');
  try {
    for (const id of [first, second])
      expect(await w.host.resolveSelection(w.owner, id)).toEqual({
        agentId: w.agent.id,
        agentInstallationId: id,
        agentInstallationRevisionId: (await w.installations.get(w.owner, id))!.effectiveRevisionId,
        skills: []
      });
    await expect(
      w.host.resolveSelection({ kind: 'local-owner', id: newEntityId() }, first)
    ).rejects.toMatchObject({ code: 'app_store_forbidden' });
  } finally {
    await w.db.query('PRAGMA query_only=OFF');
  }
  await w.host.dispose();
  await expect(w.host.resolveSelection(w.owner, first)).rejects.toMatchObject({
    code: 'app_store_host_unavailable'
  });
});

it('rejects selection when the real installation is disabled after references were assembled', async () => {
  const w = await fixture(true);
  const id = await w.prepare();
  let trigger!: () => void;
  const changed = new Promise<void>((resolve) => {
    trigger = resolve;
  }).then(async () => {
    const current = (await w.installations.get(w.owner, id))!;
    await w.installations.control(w.owner, id, {
      action: 'disable',
      expectedRevision: current.controlRevision,
      idempotencyKey: newEntityId()
    });
  });
  const original = w.source.withInstalledSource.bind(w.source);
  w.source.withInstalledSource = (owner, itemId, versionId, consume) =>
    original(owner, itemId, versionId, async (facts) => {
      const result = await consume(facts);
      trigger();
      await changed;
      return result;
    });
  await expect(w.host.resolveSelection(w.owner, id)).rejects.toThrow();
  expect((await w.installations.get(w.owner, id))?.desiredState).toBe('disabled');
});

it.each([
  'valid',
  'reservation',
  'binding',
  'parent-stop',
  'session-stop',
  'member-revoked',
  'policy',
  'disabled'
] as const)(
  'retains the accepted parent installation after an update when the Session child reserves a narrower budget (%s)',
  async (change) => {
    const w = await executionFixture();
    const selected = await w.prepare(w.first, null);
    const runs = await SqliteRunStore.open(w.db, {
      sessions: new PgMirroringSessionLedgerQueries(w.db)
    });
    const sessions = await openSqliteSessionStore(w.db);
    const admission = localSessionAdmission(w.db, localAdmissionRunPort(w.db));
    const runService = new AgentRunService({
      store: runs,
      targets: [],
      resolver: w.authority,
      revalidator: w.authority,
      scope: { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId },
      authority: 'isolated-binding',
      defaultExecutionKind: () => 'harness'
    });
    const execution = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs: runService,
      runStore: runs,
      workspaceId: w.execution.workspaceId,
      nativeTools: [],
      resolveAgent: createSessionAgentResolver(w.lifecycle, w.pins),
      session: { store: sessions, admission }
    });
    const actor: SessionActorRef = {
      type: 'human',
      id: w.scope.userId,
      authorityCeiling: {
        tenantId: w.scope.tenantId,
        workspaceId: w.execution.workspaceId,
        localOwnerAuthentication: w.execution.localOwnerAuthentication
      }
    };
    const scope = { tenantId: w.scope.tenantId, workspaceId: w.execution.workspaceId };
    const submit = async (service: SessionService, installationId: string) => {
      const draft = await service.createDraft(scope.tenantId, actor);
      return service.submit(scope, actor, {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: 'Persist selected installation',
        agentId: w.agent.id,
        agentInstallationId: installationId
      });
    };
    const service = new SessionService({ store: sessions, admission, execution });
    const accepted = await submit(service, selected);
    expect(accepted).toMatchObject({ ok: true });
    if (!accepted.ok) throw new Error('Session submission failed');
    const session = (await sessions.getSession(scope, accepted.sessionId))!;
    expect(
      session.mainRunId,
      JSON.stringify(await sessions.listEvents(scope, accepted.sessionId, {}))
    ).toBeTruthy();
    const original = (await runs.getRun(session.mainRunId!))!;
    expect(original.binding?.agent).toMatchObject({
      agentId: w.agent.id,
      installationId: selected,
      storeInstallation: { itemId: w.first.item.id }
    });

    const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
    await w.author.updateDraft({
      ...w.scope,
      agentId: w.agent.id,
      actor: w.scope.userId,
      expectedVersion: draft.version,
      spec: { ...draft.spec, instructions: { system: 'New tasks use this updated installation.' } }
    });
    await w.prepare(await w.publish(), selected);
    const preflight = await execution.preflight({
      idempotencyKey: newEntityId(),
      prompt: 'Child task',
      actor,
      plugins: [],
      sessionId: session.id,
      parentRunId: original.id
    });
    expect(preflight).toMatchObject({ ok: true });
    if (!preflight.ok) throw new Error(preflight.reason);
    const childInputId = newEntityId();
    expect(original.status).toBe('pending');
    if (change === 'disabled') {
      const installation = (await w.installations.get(w.owner, selected))!;
      await w.installations.control(w.owner, selected, {
        action: 'disable',
        expectedRevision: installation.controlRevision,
        idempotencyKey: newEntityId()
      });
    } else if (change !== 'valid') {
      await w.db.query('CREATE TABLE test_parent_binding_target(id TEXT NOT NULL)');
      await w.db.query('INSERT INTO test_parent_binding_target VALUES (?)', [original.id]);
      const update =
        change === 'reservation'
          ? "agent_runs SET usage=json_remove(usage,'$.childBudgets') WHERE id IN (SELECT id FROM test_parent_binding_target)"
          : change === 'binding'
            ? 'agent_runs SET binding=NULL WHERE id IN (SELECT id FROM test_parent_binding_target)'
            : change === 'session-stop'
              ? 'sessions SET stop_epoch=stop_epoch+1'
              : change === 'member-revoked'
                ? "session_memberships SET status='inactive'"
                : change === 'policy'
                  ? 'sessions SET policy_revision=policy_revision+1'
                  : "agent_runs SET status='canceled' WHERE id IN (SELECT id FROM test_parent_binding_target)";
      await w.db.query(
        `CREATE TRIGGER invalidate_child_binding AFTER INSERT ON agent_runs BEGIN UPDATE ${update}; END`
      );
    }
    const childPromise = execution.submitRun({
      idempotencyKey: `delegation:${childInputId}`,
      inputId: childInputId,
      sessionId: session.id,
      parentRunId: original.id,
      runRole: 'child',
      kind: 'advance',
      prompt: 'Child task',
      stopEpoch: session.stopEpoch,
      actor: {
        ...actor,
        authorityCeiling: {
          ...(actor.authorityCeiling as Record<string, unknown>),
          executionBinding: preflight.executionBinding
        }
      }
    });
    if (change !== 'valid') {
      if (change === 'disabled')
        await expect(childPromise).resolves.toMatchObject({
          outcome: 'refused',
          reason: 'release_revoked'
        });
      else
        await expect(childPromise).rejects.toMatchObject({
          code: 'engine_expectation_failed'
        });
      expect((await w.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(1);
      expect((await runs.getRun(original.id))?.binding).toEqual(original.binding);
      expect((await runs.getRun(original.id))?.status).toBe('pending');
      return;
    }
    const child = await childPromise;
    expect(child, JSON.stringify(child)).toMatchObject({ outcome: 'created' });
    const children = (await w.db.query('SELECT id FROM agent_runs WHERE id<>?', [original.id]))
      .rows;
    expect(children).toHaveLength(1);
    const stored = (await runs.getRun(String(children[0]!.id)))!;
    expect(stored.binding?.agent).toEqual(original.binding?.agent);
    const childAdmission = {
      sessionId: session.id,
      inputId: childInputId,
      stopEpoch: session.stopEpoch,
      role: 'child' as const,
      parentRunId: original.id
    };
    const childContext = stored.input.sessionContext!;
    expect(
      await runs.findAcceptedChildBinding(scope, stored.binding!, childAdmission, childContext)
    ).toMatchObject({ runId: original.id, binding: original.binding });
    for (const changedBinding of [
      buildExecutionBinding({
        ...stored.binding!,
        budget: { ...stored.binding!.budget, maxCalls: 17 }
      }),
      buildExecutionBinding({ ...stored.binding!, model: null }),
      buildExecutionBinding({ ...stored.binding!, agent: null }),
      buildExecutionBinding({
        ...stored.binding!,
        principal: { ...stored.binding!.principal, workspaceId: 'another-workspace' }
      })
    ]) {
      expect(changedBinding).not.toEqual(stored.binding);
      expect(
        await runs.findAcceptedChildBinding(scope, changedBinding, childAdmission, childContext)
      ).toBeNull();
    }
    expect(
      await runs.findAcceptedChildBinding(
        scope,
        stored.binding!,
        { ...childAdmission, inputId: newEntityId() },
        childContext
      )
    ).toBeNull();
    expect(
      await runs.findAcceptedChildBinding(scope, stored.binding!, childAdmission, {
        ...childContext,
        sessionId: newEntityId()
      })
    ).toBeNull();
    expect(
      await runs.findAcceptedChildBinding(scope, stored.binding!, childAdmission, {
        ...childContext,
        budgetDeadlineAt: Date.now() + 1000
      })
    ).toBeNull();
    expect(stored.binding?.budget.maxCalls).toBe(16);
    expect(stored.binding?.budget).not.toEqual(original.binding?.budget);
    expect(stored.binding?.budget).toEqual(
      (await runs.getRun(original.id))?.usage.childBudgets?.[childInputId]?.budget
    );
    expect((await runs.getRun(original.id))?.binding).toEqual(original.binding);
  }
);
