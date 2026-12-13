import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  AgentAuthoringService,
  InMemoryAgentPlatformStore,
  newPluginDefinition,
  newPluginProviderRevision,
  newPluginResolution,
  type AgentAuthoringSnapshotRecord,
  type InstallationDesiredConfigurationRecord,
  type WorkflowDebugRuntimeRevisionRecord,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';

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

it('moves checkpoint records into their tables in place and reopens without moving them again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-platform-tables-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'agent-platform.sqlite');
  const tenantId = newEntityId();
  const memory = new InMemoryAgentPlatformStore();
  const { agent } = await new AgentAuthoringService(memory).createAgent({
    tenantId,
    actor: 'author-1',
    name: 'Checkpoint agent'
  });
  const draft = (await memory.getDraft(tenantId, agent.id))!;
  const editor = (await memory.getEditorDocument(tenantId, agent.id))!;
  const snapshot: AgentAuthoringSnapshotRecord = {
    id: newEntityId(),
    tenantId,
    agentId: agent.id,
    purpose: 'debug',
    behaviorDigest: dg('1'),
    authorityDigest: dg('2'),
    workflowBindings: [{ workflowId: 'w1' }],
    capabilityResolutions: [],
    viewDigest: dg('3'),
    canonicalSpec: undefined,
    createdBy: 'author-1',
    createdAt: NOW
  };
  const legacySnapshotId = newEntityId();
  const revision: WorkflowDebugRuntimeRevisionRecord = {
    id: newEntityId(),
    tenantId,
    workflowId: newEntityId(),
    snapshotId: newEntityId(),
    behaviorDigest: dg('4'),
    revisionDigest: dg('5'),
    planDigest: dg('6'),
    triggers: [{ triggerId: 'manual', kind: 'manual' }],
    environmentId: '',
    createdBy: 'author-1',
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 60_000)
  };
  const configuration: InstallationDesiredConfigurationRecord = {
    tenantId,
    installationId: newEntityId(),
    environmentId: 'default',
    generation: 1,
    specDigest: dg('7'),
    configuration: [{ name: 'LOG_LEVEL', value: 'info', secretRef: '' }],
    createdBy: 'author-1',
    updatedBy: 'author-1',
    createdAt: NOW,
    updatedAt: NOW
  };
  const definition = newPluginDefinition({
    id: 'pdef_checkpoint',
    key: 'web-search',
    interfaceSchemaDigest: dg('8'),
    operations: ['search'],
    actor: 'ops',
    now: NOW
  });
  const provider = newPluginProviderRevision({
    tenantId,
    id: 'pprv_checkpoint',
    definition,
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
  const resolution = newPluginResolution({
    id: 'pres_checkpoint',
    candidate: { tenantId, agentId: agent.id, id: newEntityId(), candidateDigest: dg('b') },
    dependency: { id: 'web-search', kind: 'plugin', revisionDigest: definition.revisionDigest },
    binding: { id: 'binding-search', pluginDependencyId: 'web-search', operations: ['search'] },
    definition,
    provider,
    actor: 'author-1',
    now: NOW
  });
  await memory.insertAgentSnapshot(snapshot);
  await memory.insertWorkflowDebugRevision(revision);
  await memory.putInstallationConfiguration(configuration, 0);
  await memory.createOrGetPluginDefinition(definition);
  await memory.createOrGetPluginProviderRevision(provider);
  await memory.createOrGetPluginResolution(resolution);
  const maps = memory.snapshot();
  const {
    capabilityResolutions: _seals,
    viewDigest: _view,
    ...legacySnapshot
  } = {
    ...snapshot,
    id: legacySnapshotId
  };
  (maps['agentSnapshots'] as Map<string, unknown>).set(`${tenantId}${legacySnapshotId}`, {
    ...legacySnapshot
  });

  let db = await SqliteDatabase.open(path);
  await openSqliteAgentPlatformStore(db);
  const snapshotId = newEntityId();
  await db.query('INSERT INTO agent_platform_state_chunks VALUES(?,?,?)', [
    snapshotId,
    0,
    deflateRawSync(serialize({ schema: 10, maps })).toString('base64')
  ]);
  await db.query('INSERT INTO agent_platform_state VALUES(1,1,?)', [`ref:${snapshotId}`]);
  await db.close();

  for (const _open of ['migrating', 'reopened']) {
    db = await SqliteDatabase.open(path);
    try {
      const store = await openSqliteAgentPlatformStore(db);
      const saved = await checkpoint(db);
      expect(saved.schema).toBe(13);
      expect(Object.keys(saved.maps)).toEqual(['runtimePackageDrafts']);
      expect(await store.getAgent(tenantId, agent.id)).toEqual({
        ...agent,
        description: undefined,
        i18n: { defaultLocale: 'zh-CN', translations: {} }
      });
      expect(await store.getDraft(tenantId, agent.id)).toEqual(draft);
      expect(await store.getEditorDocument(tenantId, agent.id)).toEqual(editor);
      expect(await store.getAgentSnapshot(tenantId, snapshot.id)).toEqual(snapshot);
      expect(await store.getAgentSnapshot(tenantId, legacySnapshotId)).toEqual({
        ...snapshot,
        id: legacySnapshotId,
        capabilityResolutions: [],
        viewDigest: ''
      });
      expect(await store.getWorkflowDebugRevision(tenantId, revision.id)).toEqual(revision);
      expect(
        await store.getInstallationConfiguration(
          tenantId,
          configuration.installationId,
          configuration.environmentId
        )
      ).toEqual(configuration);
      expect(await store.getPluginDefinitionByDigest(definition.revisionDigest)).toEqual(
        definition
      );
      expect(await store.getPluginProviderRevision(tenantId, provider.id)).toEqual(provider);
      expect(await store.listPluginResolutions(tenantId, resolution.candidateId)).toEqual([
        resolution
      ]);
      expect(
        Number(
          (await db.query('SELECT count(*) AS n FROM agent_authoring_snapshots')).rows[0]!['n']
        )
      ).toBe(2);
    } finally {
      await db.close();
    }
  }
});
