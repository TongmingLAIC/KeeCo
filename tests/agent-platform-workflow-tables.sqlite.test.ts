import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { migrateAssetDocument } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  fingerprintWorkflowSpec,
  newPluginDefinition,
  newPluginProviderRevision,
  newWorkflowPluginResolution,
  type WorkflowDraftRecord,
  type WorkflowRuntimeRevisionRecord,
  type WorkflowSpec,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { definition, start, end, literal, edge } from './helpers/graph-driver-fixtures.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const dg = (fill: string) => `sha256:${fill.repeat(64)}`;
const NOW = new Date('2026-09-18T00:00:00.000Z');

async function checkpoint(db: SqliteDatabase) {
  const head = (await db.query('SELECT state FROM agent_platform_state')).rows[0]!;
  const chunks = (
    await db.query(
      'SELECT bytes FROM agent_platform_state_chunks WHERE snapshot_id=? ORDER BY ordinal',
      [String(head['state']).slice(4)]
    )
  ).rows;
  return deserialize(
    inflateRawSync(Buffer.from(chunks.map((row) => row['bytes']).join(''), 'base64'))
  ) as { schema: number; maps: Record<string, Map<string, unknown>> };
}

const workflowMaps = [
  'workflows',
  'workflowDrafts',
  'workflowEditors',
  'workflowRevisions',
  'workflowSnapshots',
  'workflowCandidates',
  'workflowEvidence',
  'workflowDecisions',
  'workflowReleases',
  'workflowRevocations',
  'workflowRuntimeRevisions',
  'workflowPluginResolutions',
  'workflowInstallations'
];

it('moves the workflow plane out of the checkpoint in place, upgrading legacy drafts once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-tables-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'agent-platform.sqlite');
  const tenantId = newEntityId();
  const actor = 'author-1';
  const memory = new InMemoryAgentPlatformStore();
  const authoring = new WorkflowAuthoringService(memory);
  const lifecycle = new WorkflowLifecycleService(memory);
  const { workflow } = await authoring.createWorkflow({
    tenantId,
    actor,
    name: 'Checkpoint workflow',
    spec: definition([start(), end(literal('first'))], [edge('start', 'end')])
  });
  const identity = { tenantId, workflowId: workflow.id, actor };
  const { candidate } = await lifecycle.createCandidate(identity);
  await lifecycle.recordValidation({ ...identity, candidateId: candidate.id });
  const admission = await lifecycle.admitCandidate({ ...identity, candidateId: candidate.id });
  const published = await lifecycle.publishRelease({
    ...identity,
    revisionId: admission.revision!.id,
    channel: 'stable',
    environmentId: newEntityId()
  });
  const { revocation } = await lifecycle.revokeRelease({
    ...identity,
    releaseId: published.release.id,
    reasonCode: 'withdrawn'
  });
  const pluginDefinition = newPluginDefinition({
    id: 'pdef_workflow_checkpoint',
    key: 'web-search',
    interfaceSchemaDigest: dg('8'),
    operations: ['search'],
    actor: 'ops',
    now: NOW
  });
  const provider = newPluginProviderRevision({
    tenantId,
    id: 'pprv_workflow_checkpoint',
    definition: pluginDefinition,
    kind: 'platform',
    protocol: 'builtin',
    sourceId: 'platform',
    sourceRevisionId: 'builtin-web-search-1',
    sourceRevisionDigest: dg('9'),
    operations: ['search'],
    policyDigest: dg('a'),
    mcp: null,
    revoked: false,
    actor: 'ops',
    now: NOW
  });
  const resolution = newWorkflowPluginResolution({
    id: 'wres_checkpoint',
    candidate: {
      tenantId,
      workflowId: workflow.id,
      id: candidate.id,
      candidateDigest: candidate.candidateDigest
    },
    dependency: {
      id: 'web-search',
      kind: 'plugin',
      revisionDigest: pluginDefinition.revisionDigest
    },
    binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
    definition: pluginDefinition,
    provider,
    actor,
    now: NOW
  });
  await memory.createOrGetPluginDefinition(pluginDefinition);
  await memory.createOrGetPluginProviderRevision(provider);
  await memory.createOrGetWorkflowPluginResolutionsBatch([resolution]);

  const installation = {
    id: newEntityId(),
    ownerId: newEntityId(),
    tenantId,
    workflowId: workflow.id,
    releaseId: published.release.id,
    runtimeRevisionId: published.runtimeRevision.id,
    runtimeRevisionDigest: published.runtimeRevision.runtimeRevisionDigest,
    status: 'installed' as const,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW
  };
  await memory.putWorkflowInstallation(installation, null);

  const maps = memory.snapshot();
  const draftKey = `${tenantId}${workflow.id}`;
  const draft = maps['workflowDrafts']!.get(draftKey) as WorkflowDraftRecord;
  const legacySpec = {
    ...draft.spec,
    metadata: { ...draft.spec.metadata, name: { zh: '旧流程', en: 'Old flow' } }
  } as unknown as WorkflowSpec;
  const upgradedSpec = migrateAssetDocument(legacySpec);
  expect(upgradedSpec).not.toEqual(legacySpec);
  (maps['workflowDrafts'] as Map<string, unknown>).set(draftKey, { ...draft, spec: legacySpec });
  const runtimeKey = `${tenantId}${published.runtimeRevision.id}`;
  const { pluginResolutionDigests: _digests, ...legacyRuntime } = maps[
    'workflowRuntimeRevisions'
  ]!.get(runtimeKey) as WorkflowRuntimeRevisionRecord;
  (maps['workflowRuntimeRevisions'] as Map<string, unknown>).set(runtimeKey, legacyRuntime);

  let db = await SqliteDatabase.open(path);
  await openSqliteAgentPlatformStore(db);
  const snapshotId = newEntityId();
  await db.query('INSERT INTO agent_platform_state_chunks VALUES(?,?,?)', [
    snapshotId,
    0,
    deflateRawSync(serialize({ schema: 11, maps })).toString('base64')
  ]);
  await db.query('INSERT INTO agent_platform_state VALUES(1,1,?)', [`ref:${snapshotId}`]);
  await db.close();

  for (const _open of ['migrating', 'reopened']) {
    db = await SqliteDatabase.open(path);
    try {
      const store = await openSqliteAgentPlatformStore(db);
      const saved = await checkpoint(db);
      expect(saved.schema).toBe(13);
      for (const name of workflowMaps) expect(saved.maps).not.toHaveProperty(name);
      // Stored workflows always carry i18n; a record created without one reads back the default.
      expect(await store.getWorkflow(tenantId, workflow.id)).toEqual({
        i18n: { defaultLocale: 'zh-CN', translations: {} },
        ...workflow
      });
      expect(await store.getWorkflowDraft(tenantId, workflow.id)).toEqual({
        ...draft,
        spec: upgradedSpec,
        digest: fingerprintWorkflowSpec(upgradedSpec).digest,
        version: draft.version + 1
      });
      expect(
        (
          await db.query('SELECT original FROM asset_authoring_i18n_backup WHERE kind=? AND id=?', [
            'workflow',
            draft.id
          ])
        ).rows.map((row) => JSON.parse(String(row['original'])).spec)
      ).toEqual([JSON.parse(JSON.stringify(legacySpec))]);
      expect(await store.getWorkflowEditorDocument(tenantId, workflow.id)).toEqual(
        await memory.getWorkflowEditorDocument(tenantId, workflow.id)
      );
      expect(await store.listWorkflowRevisions(tenantId, workflow.id)).toEqual([
        admission.revision
      ]);
      expect(await store.getWorkflowSnapshot(tenantId, candidate.snapshotId)).toEqual(
        await memory.getWorkflowSnapshot(tenantId, candidate.snapshotId)
      );
      expect(await store.listWorkflowCandidates(tenantId, workflow.id)).toEqual([candidate]);
      expect(await store.listWorkflowEvidence(tenantId, candidate.id)).toEqual(
        await memory.listWorkflowEvidence(tenantId, candidate.id)
      );
      expect(await store.listWorkflowDecisionsForCandidate(tenantId, candidate.id)).toEqual([
        admission.decision
      ]);
      expect(await store.getWorkflowRelease(tenantId, published.release.id)).toEqual(
        published.release
      );
      expect(
        await store.getWorkflowReleaseRevocationForRelease(tenantId, published.release.id)
      ).toEqual(revocation);
      expect(
        await store.getWorkflowRuntimeRevision(tenantId, published.runtimeRevision.id)
      ).toEqual({ ...published.runtimeRevision, pluginResolutionDigests: [] });
      expect(await store.listWorkflowPluginResolutions(tenantId, candidate.id)).toEqual([
        resolution
      ]);
      expect(await store.getWorkflowInstallation(installation.ownerId, installation.id)).toEqual(
        installation
      );
      expect(await store.listWorkflowInstallations(installation.ownerId)).toEqual([installation]);
    } finally {
      await db.close();
    }
  }
});
