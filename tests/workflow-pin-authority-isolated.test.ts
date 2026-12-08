import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  type ModelCatalogStore,
  SqlModelCatalogStore,
  openSqliteModelCatalogStore
} from '@keeco/model-gateway';
import {
  WorkflowAuthoringService,
  AgentAuthoringService,
  AgentLifecycleService,
  parseAgentSpec,
  WorkflowLifecycleService,
  WorkflowDebugService,
  CandidatePluginResolutionService,
  newPluginDefinition,
  newPluginProviderRevision,
  encodeAgentDebugPluginSeal,
  type AgentPlatformStore,
  SqlAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import {
  PgWorkflowRuntime,
  WorkflowAgentPinAuthority,
  StoredWorkflowGraphArtifacts,
  SqlWorkflowExecutionStore,
  openSqliteWorkflowExecutionStore,
  NativeGraphExecutionPort,
  GraphWaitInteractions,
  sqliteWorkflowInteractionStore,
  type WorkflowExecutionStore
} from '@keeco/execution-plane';
import { PgRunStore, SqliteRunStore, type RunStore } from '@keeco/agent-runtime';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import {
  definition,
  fixtures,
  start,
  end,
  edge,
  literal,
  modelCallGraph
} from './helpers/graph-driver-fixtures.js';

// Actual durable domain records and graph compilation only. No model calls or simulated executor.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync('.local/test-database.yaml') ? it.skip : it;
  test(`${driver}: workflow pins preserve sealed versions and reject revoked or mismatched chains`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-pins-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    try {
      let store: AgentPlatformStore, models: ModelCatalogStore;
      let runtime: PgWorkflowRuntime | undefined;
      let executions: WorkflowExecutionStore;
      let runs: RunStore;
      let graph: NativeGraphExecutionPort;
      let pg: ReturnType<typeof createPool> | undefined;
      if (driver === 'sqlite') {
        const db = await SqliteDatabase.open(join(root, 'pins.sqlite'));
        cleanup.push(() => db.close());
        store = await openSqliteAgentPlatformStore(db);
        const queue = await openSqliteWorkflowExecutionStore(db);
        executions = queue;
        runs = await SqliteRunStore.open(db);
        graph = new NativeGraphExecutionPort({
          agentPins: null,
          artifacts: new StoredWorkflowGraphArtifacts(store, executions),
          interactions: new GraphWaitInteractions(sqliteWorkflowInteractionStore(db))
        });
        const catalog = await openSqliteModelCatalogStore(db);
        models = catalog;
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Isolated test database required');
        const schema = `workflow_pins_${randomBytes(6).toString('hex')}`;
        const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        cleanup.push(async () => {
          await dropTestSchema(pool, schema);
          await pool.end();
        });
        await migrate(pool, resolve('migrations'), schema);
        pg = pool;
        store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        });
        executions = new SqlWorkflowExecutionStore(postgresEngine(pool, { detached: true }));
        models = new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
          preferences: { owner: 'account' }
        });
        runs = new PgRunStore(pool);
        runtime = new PgWorkflowRuntime({
          pool,
          models,
          runs,
          workspaceId: newEntityId(),
          workerId: newEntityId()
        });
        graph = runtime.graph;
      }
      const tenantId = newEntityId(),
        actor = newEntityId();
      const authoring = new WorkflowAuthoringService(store);
      const lifecycle = new WorkflowLifecycleService(store);
      const debug = new WorkflowDebugService(store);
      const authority = new WorkflowAgentPinAuthority({ store, models });
      const artifacts = new StoredWorkflowGraphArtifacts(store, executions);
      const spec = definition([start(), end(literal('first'))], [edge('start', 'end')]);
      const { workflow } = await authoring.createWorkflow({
        tenantId,
        actor,
        name: 'Sealed workflow',
        spec
      });
      const workflowId = workflow.id;
      const publish = async () => {
        const { candidate } = await lifecycle.createCandidate({ tenantId, workflowId, actor });
        await lifecycle.recordValidation({
          tenantId,
          workflowId,
          candidateId: candidate.id,
          actor
        });
        const admitted = await lifecycle.admitCandidate({
          tenantId,
          workflowId,
          candidateId: candidate.id,
          actor
        });
        expect(admitted.revision).not.toBeNull();
        const publication = await lifecycle.publishRelease({
          tenantId,
          workflowId,
          revisionId: admitted.revision!.id,
          channel: 'stable',
          environmentId: newEntityId(),
          actor
        });
        return { ...publication, candidate, decision: admitted.decision };
      };
      const first = await publish();
      const firstReference = {
        tenantId,
        workflowId,
        runtimeAuthority: 'production',
        runtimeRevisionId: first.runtimeRevision.id
      };
      const firstSpec = await artifacts.sealedSpec(firstReference);
      expect(firstSpec).not.toBeNull();
      const firstView = await authority.resolveInstalledRelease({
        tenantId,
        agentId: first.runtimeRevision.id
      });
      expect(firstView.release.id).toBe(first.runtimeRevision.id);
      expect(firstView.graph?.artifactRevisionDigest).toBe(
        first.runtimeRevision.runtimeRevisionDigest
      );
      expect(firstView.configuration).toEqual({ models: [], skills: [], plugins: [] });
      if (runtime) {
        expect(
          (await runtime.admitProductionRevision(tenantId, first.runtimeRevision.id))
            .workflowPlanDigest
        ).toBe(firstView.graph?.plan.digest);
      }
      const changed = definition([start(), end(literal('second'))], [edge('start', 'end')]);
      await authoring.saveDraft({ tenantId, workflowId, expectedVersion: 1, spec: changed, actor });
      const second = await publish();
      expect(await artifacts.sealedSpec(firstReference)).toEqual(firstSpec);
      expect(await artifacts.sealedSpec({ ...firstReference, tenantId: newEntityId() })).toBeNull();
      expect(
        await artifacts.sealedSpec({ ...firstReference, workflowId: newEntityId() })
      ).toBeNull();
      expect(
        await artifacts.sealedSpec({ ...firstReference, runtimeAuthority: 'unknown' })
      ).toBeNull();
      const latest = await authority.admitLatestProduction({ tenantId, workflowId });
      expect(latest.release.id).toBe(second.runtimeRevision.id);
      expect(latest.graph?.plan.digest).not.toBe(firstView.graph?.plan.digest);
      expect(
        (await authority.resolveInstalledRelease({ tenantId, agentId: first.runtimeRevision.id }))
          .graph?.plan.digest
      ).toBe(firstView.graph?.plan.digest);
      await expect(
        authority.resolveInstalledRelease({
          tenantId: newEntityId(),
          agentId: first.runtimeRevision.id
        })
      ).rejects.toMatchObject({ code: 'agent_installation_not_found' });
      await lifecycle.revokeRelease({
        tenantId,
        workflowId,
        releaseId: first.release.id,
        reasonCode: 'withdrawn',
        actor
      });
      await expect(
        authority.resolveInstalledRelease({ tenantId, agentId: first.runtimeRevision.id })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
      expect(await artifacts.sealedSpec(firstReference)).toEqual(firstSpec);
      expect((await authority.admitLatestProduction({ tenantId, workflowId })).release.id).toBe(
        second.runtimeRevision.id
      );
      // Revoking approval after publication must invalidate the already sealed runtime too.
      await lifecycle.revokeAdmission({
        tenantId,
        workflowId,
        candidateId: second.candidate.id,
        decisionId: second.decision.id,
        reasonCodes: ['withdrawn'],
        actor
      });
      await expect(
        authority.resolveInstalledRelease({ tenantId, agentId: second.runtimeRevision.id })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
      if (runtime) {
        await expect(
          runtime.admitProductionRevision(tenantId, second.runtimeRevision.id)
        ).rejects.toMatchObject({ code: 'agent_release_revoked' });
      }
      await expect(authority.admitLatestProduction({ tenantId, workflowId })).rejects.toMatchObject(
        { code: 'agent_release_revoked' }
      );

      const { snapshot } = await debug.createDebugSnapshot({ tenantId, workflowId, actor });
      const { revision } = await debug.compileDebugRuntimeRevision({
        tenantId,
        workflowId,
        snapshotId: snapshot.id,
        actor
      });
      const debugReference = {
        tenantId,
        workflowId,
        runtimeAuthority: 'debug',
        runtimeRevisionId: revision.id
      };
      expect(await artifacts.sealedSpec(debugReference)).toEqual(snapshot.canonicalSpec);
      const debugView = await authority.resolveInstalledRelease({ tenantId, agentId: revision.id });
      expect(debugView.graph?.plan.digest).toBe(latest.graph?.plan.digest);
      const expired = new WorkflowAgentPinAuthority({
        store,
        models,
        now: () => revision.expiresAt
      });
      await expect(
        expired.resolveInstalledRelease({ tenantId, agentId: revision.id })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
      const { workflow: other } = await authoring.createWorkflow({
        tenantId,
        actor,
        name: 'Other workflow',
        spec
      });
      const { snapshot: otherSnapshot } = await debug.createDebugSnapshot({
        tenantId,
        workflowId: other.id,
        actor
      });
      const crossReference = {
        ...revision,
        id: newEntityId(),
        snapshotId: otherSnapshot.id,
        revisionDigest: 'sha256:' + 'b'.repeat(64)
      };
      await store.insertWorkflowDebugRevision(crossReference);
      expect(
        await artifacts.sealedSpec({ ...debugReference, runtimeRevisionId: crossReference.id })
      ).toBeNull();
      await expect(
        authority.resolveInstalledRelease({ tenantId, agentId: crossReference.id })
      ).rejects.toMatchObject({ code: 'agent_installation_not_found' });
      const changedDigest = {
        ...revision,
        id: newEntityId(),
        behaviorDigest: 'sha256:' + 'c'.repeat(64),
        revisionDigest: 'sha256:' + 'd'.repeat(64)
      };
      await store.insertWorkflowDebugRevision(changedDigest);
      await expect(
        authority.resolveInstalledRelease({ tenantId, agentId: changedDigest.id })
      ).rejects.toMatchObject({ code: 'agent_pin_drift' });

      const digest = (value: string) =>
        'sha256:' + createHash('sha256').update(value).digest('hex');
      const plugin = newPluginDefinition({
        id: newEntityId(),
        key: 'pin-documents',
        interfaceSchemaDigest: digest('document-schema'),
        operations: ['read'],
        actor,
        now: new Date()
      });
      await store.createOrGetPluginDefinition(plugin);
      const provider = newPluginProviderRevision({
        tenantId,
        id: newEntityId(),
        definition: plugin,
        kind: 'platform',
        protocol: 'builtin',
        sourceId: 'platform',
        sourceRevisionId: newEntityId(),
        sourceRevisionDigest: digest('source'),
        operations: ['read'],
        policyDigest: digest('policy'),
        mcp: null,
        revoked: false,
        actor,
        now: new Date()
      });
      await store.createOrGetPluginProviderRevision(provider);
      const pluginSpec = definition(
        [start(), end(literal('plugin metadata'))],
        [edge('start', 'end')]
      );
      pluginSpec.pluginBindings = [
        { id: 'documents', pluginDependencyId: plugin.key, operations: ['read'] }
      ];
      pluginSpec.dependencyRequirements = [
        { id: plugin.key, kind: 'plugin', revisionDigest: plugin.revisionDigest }
      ];
      const { workflow: withPlugin } = await authoring.createWorkflow({
        tenantId,
        actor,
        name: 'Plugin pins',
        spec: pluginSpec
      });
      const { candidate: pluginCandidate } = await lifecycle.createCandidate({
        tenantId,
        workflowId: withPlugin.id,
        actor
      });
      const [resolution] = await new CandidatePluginResolutionService(
        store
      ).resolveWorkflowCandidatePlugins(
        { tenantId, userId: actor },
        {
          workflowId: withPlugin.id,
          candidateId: pluginCandidate.id,
          selections: [{ bindingId: 'documents', providerRevisionId: provider.id }]
        }
      );
      const { snapshot: pluginSnapshot } = await debug.createDebugSnapshot({
        tenantId,
        workflowId: withPlugin.id,
        actor
      });
      const { revision: pluginRuntime } = await debug.compileDebugRuntimeRevision({
        tenantId,
        workflowId: withPlugin.id,
        snapshotId: pluginSnapshot.id,
        candidateId: pluginCandidate.id,
        actor
      });
      const pluginReference = {
        tenantId,
        workflowId: withPlugin.id,
        runtimeAuthority: 'debug',
        runtimeRevisionId: pluginRuntime.id
      };
      expect(await artifacts.pluginDigest(pluginReference, 'documents')).toBe(
        resolution!.resolutionDigest
      );
      expect(await artifacts.pluginDigest(pluginReference, 'another-binding')).toBeUndefined();
      expect(
        await artifacts.pluginDigest({ ...pluginReference, tenantId: newEntityId() }, 'documents')
      ).toBeUndefined();
      const pluginView = await authority.resolveInstalledRelease({
        tenantId,
        agentId: pluginRuntime.id
      });
      expect(pluginView.configuration?.plugins).toEqual([
        expect.objectContaining({
          dependencyId: plugin.key,
          resolutionDigest: resolution!.resolutionDigest,
          allowedOperations: ['read'],
          provider: expect.objectContaining({ providerRevisionId: provider.id })
        })
      ]);
      await lifecycle.recordValidation({
        tenantId,
        workflowId: withPlugin.id,
        candidateId: pluginCandidate.id,
        actor
      });
      const pluginAdmission = await lifecycle.admitCandidate({
        tenantId,
        workflowId: withPlugin.id,
        candidateId: pluginCandidate.id,
        actor
      });
      const pluginPublication = await lifecycle.publishRelease({
        tenantId,
        workflowId: withPlugin.id,
        revisionId: pluginAdmission.revision!.id,
        channel: 'stable',
        environmentId: newEntityId(),
        actor
      });
      expect(
        (
          await authority.resolveInstalledRelease({
            tenantId,
            agentId: pluginPublication.runtimeRevision.id
          })
        ).configuration?.plugins
      ).toEqual(pluginView.configuration?.plugins);
      expect(
        await artifacts.pluginDigest(
          {
            ...pluginReference,
            runtimeAuthority: 'production',
            runtimeRevisionId: pluginPublication.runtimeRevision.id
          },
          'documents'
        )
      ).toBe(resolution!.resolutionDigest);
      const missingPin = {
        ...pluginRuntime,
        id: newEntityId(),
        revisionDigest: digest('missing-pin'),
        pluginResolutionDigests: []
      };
      await store.insertWorkflowDebugRevision(missingPin);
      expect(
        await artifacts.pluginDigest(
          { ...pluginReference, runtimeRevisionId: missingPin.id },
          'documents'
        )
      ).toBeUndefined();
      await expect(
        authority.resolveInstalledRelease({ tenantId, agentId: missingPin.id })
      ).rejects.toMatchObject({ code: 'plugin_operation_revoked' });

      // The graph loader must use both the tenant and the persisted execution/run link.
      const { execution } = await executions.create({
        ...debugReference,
        runtimeAuthority: 'debug',
        runtimeRevisionDigest: revision.revisionDigest,
        workflowPlanDigest: debugView.graph!.plan.digest,
        triggerId: 'manual',
        triggerKind: 'manual',
        createdBy: actor,
        input: 'persisted input'
      });
      const runId = newEntityId();
      const submitted = await runs.submitRun({
        tenantId,
        workspaceId: newEntityId(),
        runId,
        taskId: newEntityId(),
        authority: 'artifact-storage-test',
        idempotencyKey: 'workflow:' + execution.id,
        idempotencyDigest: digest('artifact-run'),
        prompt: '"persisted input"',
        tools: [],
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
        binding: null,
        principal: null,
        history: null,
        now: new Date()
      });
      if (submitted.outcome !== 'created') throw new Error('Expected fresh ledger record');
      expect(await graph.load(submitted.run)).toBeNull();
      expect(await artifacts.execution(tenantId, execution.id, runId)).toBeNull();
      const [claim] = await executions.claimPending({
        workerId: 'artifact-check',
        staleClaimMs: 1000,
        limit: 10
      });
      expect(await executions.attachRun(claim!, runId)).toBe(true);
      expect(await graph.load(submitted.run)).toMatchObject({
        plan: { digest: debugView.graph!.plan.digest },
        input: { kind: 'string', value: 'persisted input' }
      });
      expect(await graph.load({ ...submitted.run, id: newEntityId() })).toBeNull();
      expect(await graph.load({ ...submitted.run, tenantId: newEntityId() })).toBeNull();
      expect((await graph.sealedPlan(firstReference))?.digest).toBe(firstView.graph!.plan.digest);
      expect((await artifacts.execution(tenantId, execution.id, runId))?.input).toBe(
        'persisted input'
      );
      expect(await artifacts.execution(tenantId, execution.id, newEntityId())).toBeNull();
      expect(await artifacts.execution(newEntityId(), execution.id, runId)).toBeNull();
      await expect(
        new StoredWorkflowGraphArtifacts(store).execution(tenantId, execution.id, runId)
      ).rejects.toMatchObject({ code: 'workflow_storage_unavailable' });

      const agentSpec = parseAgentSpec(structuredClone(fixtures.agent));
      agentSpec.pluginBindings = [
        { id: 'first-binding', pluginDependencyId: plugin.key, operations: ['read'] },
        { id: 'second-binding', pluginDependencyId: plugin.key, operations: ['read'] }
      ];
      agentSpec.dependencyRequirements = [...pluginSpec.dependencyRequirements];
      const { agent: installedAgent } = await new AgentAuthoringService(store).createAgent({
        tenantId,
        actor,
        name: 'Two bindings',
        spec: agentSpec
      });
      const { candidate: agentCandidate } = await new AgentLifecycleService(store).createCandidate({
        tenantId,
        actor,
        agentId: installedAgent.id,
        requiredSuites: ['structure']
      });
      const agentPins = await new CandidatePluginResolutionService(store).resolveCandidatePlugins(
        { tenantId, userId: actor },
        {
          agentId: installedAgent.id,
          candidateId: agentCandidate.id,
          selections: [
            { bindingId: 'first-binding', providerRevisionId: provider.id },
            { bindingId: 'second-binding', providerRevisionId: provider.id }
          ]
        }
      );
      const secondPin = agentPins.find((pin) => pin.bindingId === 'second-binding')!;
      const agentPluginReference = {
        tenantId,
        agentId: installedAgent.id,
        candidateId: agentCandidate.id,
        bindingId: 'second-binding',
        resolutionDigests: agentPins.map((pin) => pin.resolutionDigest)
      };
      expect(await artifacts.agentPluginDigest(agentPluginReference)).toBe(
        secondPin.resolutionDigest
      );
      expect(
        await artifacts.agentPluginDigest({
          ...agentPluginReference,
          resolutionDigests: agentPins
            .filter((pin) => pin.bindingId !== 'second-binding')
            .map((pin) => pin.resolutionDigest)
        })
      ).toBeUndefined();
      expect(
        await artifacts.agentPluginDigest({ ...agentPluginReference, agentId: newEntityId() })
      ).toBeUndefined();
      expect(
        await artifacts.agentPluginDigest({ ...agentPluginReference, tenantId: newEntityId() })
      ).toBeUndefined();

      // Real persisted snapshot and seals; no tool or model invocation is simulated here.
      const agentId = newEntityId(),
        snapshotId = newEntityId();
      const seals = await new CandidatePluginResolutionService(store).resolveSnapshotPluginSeals(
        { tenantId, userId: actor },
        pluginSpec,
        { agentId, snapshotId, behaviorDigest: pluginSnapshot.behaviorDigest },
        [{ bindingId: 'documents', providerRevisionId: provider.id }]
      );
      const agentSnapshot = {
        id: snapshotId,
        tenantId,
        agentId,
        purpose: 'debug' as const,
        behaviorDigest: pluginSnapshot.behaviorDigest,
        authorityDigest: digest('snapshot-metadata'),
        workflowBindings: [],
        capabilityResolutions: seals,
        viewDigest: '',
        canonicalSpec: undefined,
        createdBy: actor,
        createdAt: new Date()
      };
      await store.insertAgentSnapshot(agentSnapshot);
      const agentReference = { tenantId, agentId, snapshotId, bindingId: 'documents' };
      expect(await artifacts.agentDebugPluginDigest(agentReference)).toBe(seals[0]!.sealDigest);
      expect(
        await artifacts.agentDebugPluginDigest({ ...agentReference, tenantId: newEntityId() })
      ).toBeUndefined();
      expect(
        await artifacts.agentDebugPluginDigest({ ...agentReference, agentId: newEntityId() })
      ).toBeUndefined();
      expect(
        await artifacts.agentDebugPluginDigest({ ...agentReference, bindingId: 'absent' })
      ).toBeUndefined();
      if (pg) {
        // The previous writer omitted sealDigest. Historical bytes must remain readable
        // without a migration or generating a new snapshot identity.
        const wire = encodeAgentDebugPluginSeal(seals[0]!);
        expect(wire.sealDigest).toBe(seals[0]!.sealDigest);
        delete wire.sealDigest;
        await pg.query(
          'UPDATE agent_authoring_snapshots SET capability_resolutions=$1 WHERE tenant_id=$2 AND id=$3',
          [JSON.stringify([wire]), tenantId, snapshotId]
        );
        expect(await artifacts.agentDebugPluginDigest(agentReference)).toBe(seals[0]!.sealDigest);
        const historical = await store.getAgentSnapshot(tenantId, snapshotId);
        expect(historical?.authorityDigest).toBe(agentSnapshot.authorityDigest);
        // A wrong present digest is never repaired or accepted.
        await pg.query(
          'UPDATE agent_authoring_snapshots SET capability_resolutions=$1 WHERE tenant_id=$2 AND id=$3',
          [JSON.stringify([{ ...wire, sealDigest: digest('wrong') }]), tenantId, snapshotId]
        );
        await expect(artifacts.agentDebugPluginDigest(agentReference)).rejects.toMatchObject({
          code: 'plugin_definition_mismatch'
        });
      }
      const mismatchedSnapshotId = newEntityId();
      await store.insertAgentSnapshot({ ...agentSnapshot, id: mismatchedSnapshotId });
      const mismatchedRead = artifacts.agentDebugPluginDigest({
        ...agentReference,
        snapshotId: mismatchedSnapshotId
      });
      await expect(mismatchedRead).rejects.toMatchObject({ code: 'plugin_invalid' });
      const admissionSnapshotId = newEntityId();
      await store.insertAgentSnapshot({
        ...agentSnapshot,
        id: admissionSnapshotId,
        purpose: 'admission',
        capabilityResolutions: []
      });
      expect(
        await artifacts.agentDebugPluginDigest({
          ...agentReference,
          snapshotId: admissionSnapshotId
        })
      ).toBeUndefined();

      // No provider is configured: authority must refuse the model dependency, without a model substitute.
      const { workflow: needsModel } = await authoring.createWorkflow({
        tenantId,
        actor,
        name: 'Unavailable model',
        spec: modelCallGraph(newEntityId())
      });
      const { snapshot: modelSnapshot } = await debug.createDebugSnapshot({
        tenantId,
        workflowId: needsModel.id,
        actor
      });
      const { revision: modelRuntime } = await debug.compileDebugRuntimeRevision({
        tenantId,
        workflowId: needsModel.id,
        snapshotId: modelSnapshot.id,
        actor
      });
      await expect(
        authority.resolveInstalledRelease({ tenantId, agentId: modelRuntime.id })
      ).rejects.toMatchObject({ code: 'agent_release_revoked' });
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }, 180000);
}
